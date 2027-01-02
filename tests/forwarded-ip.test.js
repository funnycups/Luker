import { describe, expect, test } from '@jest/globals';
import {
    readForwardedIp,
    ipMatchesAny,
    parseHostHeader,
    matchesConfiguredHostWhitelist,
    isHostHeaderAllowed,
    getRequestBaseUrl,
} from '../src/express-common.js';

const options = {
    xRealIp: true,
    cfConnectingIp: true,
    xForwardedFor: true,
    requireTrustedProxy: true,
    trustedProxies: ['127.0.0.1', '::1', '10.0.0.0/24'],
};
const PROXY = '127.0.0.1';
const STRANGER = '203.0.113.7';

describe('readForwardedIp', () => {
    test('reads the headers of a trusted proxy', () => {
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, PROXY, options)).toBe('198.51.100.1');
        expect(readForwardedIp({ 'cf-connecting-ip': '198.51.100.2' }, PROXY, options)).toBe('198.51.100.2');
        expect(readForwardedIp({ 'x-forwarded-for': '198.51.100.3' }, PROXY, options)).toBe('198.51.100.3');
        expect(readForwardedIp({ 'x-forwarded-for': '198.51.100.3' }, '10.0.0.5', options)).toBe('198.51.100.3');
    });

    test('prefers CF-Connecting-IP over X-Real-IP when both are enabled', () => {
        expect(readForwardedIp({
            'cf-connecting-ip': '198.51.100.2',
            'x-real-ip': '203.0.113.99',
            'x-forwarded-for': '203.0.113.88',
        }, PROXY, options)).toBe('198.51.100.2');

        const withoutCf = { ...options, cfConnectingIp: false };
        expect(readForwardedIp({
            'cf-connecting-ip': '198.51.100.2',
            'x-real-ip': '198.51.100.1',
        }, PROXY, withoutCf)).toBe('198.51.100.1');
    });

    test('rejects invalid or oversized forwarding header values and falls back to the next valid enabled header', () => {
        const oversizedGarbage = 'x'.repeat(4096);

        expect(readForwardedIp({ 'x-real-ip': oversizedGarbage }, PROXY, options)).toBeUndefined();
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1\r\nFAKE' }, PROXY, options)).toBeUndefined();
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1, 198.51.100.2' }, PROXY, options)).toBeUndefined();

        expect(readForwardedIp({
            'cf-connecting-ip': 'not-an-ip',
            'x-real-ip': ' 198.51.100.1 ',
        }, PROXY, options)).toBe('198.51.100.1');
        expect(readForwardedIp({
            'cf-connecting-ip': oversizedGarbage,
            'x-real-ip': oversizedGarbage,
            'x-forwarded-for': '2001:db8::42',
        }, PROXY, options)).toBe('2001:db8::42');

        expect(readForwardedIp({
            'x-forwarded-for': `${oversizedGarbage}, 198.51.100.3`,
        }, PROXY, options)).toBe('198.51.100.3');
        expect(readForwardedIp({
            'x-forwarded-for': '192.0.2.1, not-an-ip',
        }, PROXY, options)).toBeUndefined();
        expect(readForwardedIp({
            'x-forwarded-for': `${oversizedGarbage}, 198.51.100.3`,
        }, STRANGER, { ...options, requireTrustedProxy: false })).toBeUndefined();
    });

    test('does not read headers from anyone else', () => {
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, STRANGER, options)).toBeUndefined();
        expect(readForwardedIp({ 'x-forwarded-for': '198.51.100.3' }, STRANGER, options)).toBeUndefined();
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, 'unknown', options)).toBeUndefined();
    });

    test('takes the last address of X-Forwarded-For that is not a trusted proxy', () => {
        // The proxy appended the address it saw; what came before it was sent by the client
        expect(readForwardedIp({ 'x-forwarded-for': '192.0.2.1, 198.51.100.3' }, PROXY, options)).toBe('198.51.100.3');
        // Two of our own proxies in a row
        expect(readForwardedIp({ 'x-forwarded-for': '198.51.100.3, 10.0.0.9' }, PROXY, options)).toBe('198.51.100.3');
        expect(readForwardedIp({ 'x-forwarded-for': '10.0.0.8, 10.0.0.9' }, PROXY, options)).toBe('10.0.0.8');
    });

    test('respects the disabled headers', () => {
        const onlyForwardedFor = { ...options, xRealIp: false, cfConnectingIp: false };
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '198.51.100.3' }, PROXY, onlyForwardedFor)).toBe('198.51.100.3');
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, PROXY, onlyForwardedFor)).toBeUndefined();
    });

    test('a wildcard trusts every sender', () => {
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, STRANGER, { ...options, trustedProxies: ['*'] })).toBe('198.51.100.1');
    });

    test('without the requirement the headers are read as before', () => {
        const legacy = { ...options, requireTrustedProxy: false };
        expect(readForwardedIp({ 'x-real-ip': '198.51.100.1' }, STRANGER, legacy)).toBe('198.51.100.1');
        expect(readForwardedIp({ 'x-forwarded-for': '192.0.2.1, 198.51.100.3' }, STRANGER, legacy)).toBe('192.0.2.1');
    });
});

describe('ipMatchesAny', () => {
    test('matches addresses, ranges and nothing else', () => {
        expect(ipMatchesAny('10.0.0.5', ['10.0.0.0/24'])).toBe(true);
        expect(ipMatchesAny('10.0.1.5', ['10.0.0.0/24'])).toBe(false);
        expect(ipMatchesAny('not an address', ['10.0.0.0/24'])).toBe(false);
    });
});

describe('host header parsing and whitelist matching', () => {
    test('matchesConfiguredHostWhitelist enforces explicit entries without allowing *.localhost or arbitrary IPs', () => {
        const allow = ['allowed.example.com', '.sub.example.org'];
        expect(matchesConfiguredHostWhitelist('allowed.example.com', allow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('ALLOWED.EXAMPLE.COM:443', allow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('sub.example.org', allow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('app.sub.example.org:8443', allow)).toBe(true);

        expect(matchesConfiguredHostWhitelist('evil.allowed.example.com', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('notsub.example.org', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('localhost', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('attacker.localhost', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('attacker.localhost:8000', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('127.0.0.1:8000', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('203.0.113.9:8000', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('[::1]:8000', allow)).toBe(false);
        expect(matchesConfiguredHostWhitelist('0x7f000001', ['127.0.0.1'])).toBe(false);

        const unnormalizedAllow = [
            'luker.example.com:8443',
            '[2001:0db8:0000:0000:0000:0000:0000:0001]:8443',
            'trailing.example.net.',
            '.wild.example.org.',
        ];
        expect(matchesConfiguredHostWhitelist('luker.example.com', unnormalizedAllow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('luker.example.com:443', unnormalizedAllow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('[2001:db8::1]:443', unnormalizedAllow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('trailing.example.net.:8000', unnormalizedAllow)).toBe(true);
        expect(matchesConfiguredHostWhitelist('api.wild.example.org', unnormalizedAllow)).toBe(true);
    });

    test('getRequestBaseUrl allows localhost, IPv4/IPv6 literals, and configured hosts while rejecting unlisted *.localhost and external domains', () => {
        const makeReq = ({
            host,
            forwardedHost = '',
            forwardedProto = '',
            remoteAddress = '127.0.0.1',
            localAddress = '127.0.0.1',
            localPort = 8000,
        }) => ({
            protocol: 'http',
            socket: { remoteAddress, localAddress, localPort },
            headers: {
                ...(host ? { host } : {}),
                ...(forwardedHost ? { 'x-forwarded-host': forwardedHost } : {}),
                ...(forwardedProto ? { 'x-forwarded-proto': forwardedProto } : {}),
            },
            get(name) {
                return this.headers[String(name).toLowerCase()];
            },
        });

        const whitelistOpts = {
            hostWhitelistEnabled: true,
            hostWhitelist: ['luker.example.com:8443'],
            trustedProxies: ['127.0.0.1'],
            requireTrustedProxy: true,
        };

        expect(getRequestBaseUrl(makeReq({ host: 'localhost:8000' }), whitelistOpts)).toBe('http://localhost:8000');
        expect(getRequestBaseUrl(makeReq({ host: '127.0.0.1:8000' }), whitelistOpts)).toBe('http://127.0.0.1:8000');
        expect(getRequestBaseUrl(makeReq({ host: '192.168.1.42:8000' }), whitelistOpts)).toBe('http://192.168.1.42:8000');
        expect(getRequestBaseUrl(makeReq({ host: '100.64.12.34:8000' }), whitelistOpts)).toBe('http://100.64.12.34:8000');
        expect(getRequestBaseUrl(makeReq({ host: '[::1]:8000' }), whitelistOpts)).toBe('http://[::1]:8000');
        expect(getRequestBaseUrl(makeReq({
            host: '127.0.0.1:8000',
            forwardedHost: 'luker.example.com',
            forwardedProto: 'https',
        }), whitelistOpts)).toBe('https://luker.example.com');

        expect(getRequestBaseUrl(makeReq({ host: 'attacker.localhost:8000' }), whitelistOpts)).toBe('http://127.0.0.1:8000');
        expect(getRequestBaseUrl(makeReq({ host: 'evil.example:8000' }), whitelistOpts)).toBe('http://127.0.0.1:8000');
        expect(getRequestBaseUrl(makeReq({
            host: 'evil.example:8000',
            localAddress: '::1',
            localPort: 8000,
        }), whitelistOpts)).toBe('http://[::1]:8000');

        // Untrusted senders cannot spoof X-Forwarded-Host, while plain HTTP honors X-Forwarded-Proto: https
        expect(getRequestBaseUrl(makeReq({
            remoteAddress: STRANGER,
            host: 'luker.example.com:8443',
            forwardedHost: 'evil.example.com',
            forwardedProto: 'https',
        }), whitelistOpts)).toBe('https://luker.example.com:8443');

        // Trusted multi-hop comma-separated headers take the first hop and validate protocol/suffixes
        const suffixWhitelistOpts = {
            ...whitelistOpts,
            hostWhitelist: ['allowed.example.com', '.example.org'],
        };
        expect(getRequestBaseUrl(makeReq({
            host: '127.0.0.1:8000',
            forwardedHost: 'allowed.example.com, internal.local',
            forwardedProto: 'https, http',
        }), suffixWhitelistOpts)).toBe('https://allowed.example.com');
        expect(getRequestBaseUrl(makeReq({
            host: '127.0.0.1:8000',
            forwardedHost: 'app.example.org',
            forwardedProto: 'https',
        }), suffixWhitelistOpts)).toBe('https://app.example.org');
        expect(getRequestBaseUrl(makeReq({
            host: 'notexample.org',
            forwardedHost: 'notexample.org',
            forwardedProto: 'https',
        }), suffixWhitelistOpts)).toBe('https://127.0.0.1:8000');
        expect(getRequestBaseUrl(makeReq({
            host: 'allowed.example.com',
            forwardedHost: 'evil.com/path',
            forwardedProto: 'javascript',
        }), suffixWhitelistOpts)).toBe('http://allowed.example.com');
    });

    test('isHostHeaderAllowed preserves localhost/IP allowance and rejects malformed or unlisted hosts', () => {
        expect(isHostHeaderAllowed(undefined, [])).toBe(true);
        expect(isHostHeaderAllowed('localhost:8000', [])).toBe(true);
        expect(isHostHeaderAllowed('demo.localhost:8000', [])).toBe(true);
        expect(isHostHeaderAllowed('127.0.0.1:8000', [])).toBe(true);
        expect(isHostHeaderAllowed('[::1]:8000', [])).toBe(true);
        expect(isHostHeaderAllowed('allowed.example.com:443', ['allowed.example.com'])).toBe(true);

        expect(isHostHeaderAllowed('evil.example', ['allowed.example.com'])).toBe(false);
        expect(isHostHeaderAllowed('chrome-extension:evil', ['allowed.example.com'])).toBe(false);
        expect(parseHostHeader('allowed.example.com:99999')).toBeNull();
        expect(parseHostHeader('[::1')).toBeNull();
    });
});
