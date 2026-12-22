// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, jest } from '@jest/globals';
import {
    createOsSystemProxyResolver,
    hasConfiguredOsProxy,
    normalizePacProxyUrl,
    normalizeProxyEndpoint,
    parseEnvProxyConfig,
    parseMacScutilProxy,
    parseWindowsInternetSettings,
    selectProxyFromOsConfig,
} from '../src/system-proxy.js';

describe('system proxy parsers', () => {
    test('normalizes bare endpoints, explicit schemes, and PAC URLs', () => {
        expect(normalizeProxyEndpoint('127.0.0.1:7890')).toBe('http://127.0.0.1:7890');
        expect(normalizeProxyEndpoint('[::1]:7890')).toBe('http://[::1]:7890');
        expect(normalizeProxyEndpoint('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
        expect(normalizeProxyEndpoint('127.0.0.1:1080', 'socks5')).toBe('socks5://127.0.0.1:1080');
        expect(normalizeProxyEndpoint('ftp://127.0.0.1:21')).toBe('');

        expect(normalizePacProxyUrl('http://127.0.0.1:7890/proxy.pac')).toBe('pac+http://127.0.0.1:7890/proxy.pac');
        expect(normalizePacProxyUrl('pac+https://proxy.example/rules.pac')).toBe('pac+https://proxy.example/rules.pac');
        expect(normalizePacProxyUrl('not-a-pac-url')).toBe('');
    });

    test('parses Windows Internet Settings single-endpoint, per-protocol, bypass, and PAC entries', () => {
        const singleOutput = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x1',
            '    ProxyServer    REG_SZ    127.0.0.1:7890',
            '    ProxyOverride    REG_SZ    localhost;127.*;*.local;<local>',
        ].join('\r\n');

        const singleCfg = parseWindowsInternetSettings(singleOutput);
        expect(singleCfg).toEqual({
            http: '',
            https: '',
            socks: '',
            all: 'http://127.0.0.1:7890',
            pac: '',
            bypass: ['localhost', '127.*', '*.local', '<local>'],
        });
        expect(selectProxyFromOsConfig(singleCfg, 'https://github.com/org/repo')).toBe('http://127.0.0.1:7890');
        expect(selectProxyFromOsConfig(singleCfg, 'http://printer.local/')).toBe('');
        expect(selectProxyFromOsConfig(singleCfg, 'http://127.0.0.1:8000/')).toBe('');

        const perProtoOutput = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x1',
            '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892',
        ].join('\r\n');

        const perProtoCfg = parseWindowsInternetSettings(perProtoOutput);
        expect(perProtoCfg.http).toBe('http://127.0.0.1:7890');
        // WinINET https=host:port specifies an HTTP CONNECT proxy, not TLS-to-proxy.
        expect(perProtoCfg.https).toBe('http://127.0.0.1:7891');
        expect(perProtoCfg.socks).toBe('socks5://127.0.0.1:7892');
        expect(selectProxyFromOsConfig(perProtoCfg, 'https://api.github.com/repos')).toBe('http://127.0.0.1:7891');
        expect(selectProxyFromOsConfig(perProtoCfg, 'http://example.com/')).toBe('http://127.0.0.1:7890');

        const pacOnlyOutput = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x0',
            '    ProxyServer    REG_SZ    127.0.0.1:9999',
            '    AutoConfigURL    REG_SZ    http://127.0.0.1:7890/proxy.pac',
        ].join('\r\n');

        const pacOnlyCfg = parseWindowsInternetSettings(pacOnlyOutput);
        expect(pacOnlyCfg.all).toBe('');
        expect(pacOnlyCfg.pac).toBe('pac+http://127.0.0.1:7890/proxy.pac');
        expect(selectProxyFromOsConfig(pacOnlyCfg, 'https://github.com/org/repo')).toBe('pac+http://127.0.0.1:7890/proxy.pac');
    });

    test('parses macOS scutil --proxy output including HTTP/HTTPS/SOCKS/PAC and ExceptionsList', () => {
        const scutilOutput = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : *.local
    3 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://127.0.0.1:7890/pac
  SOCKSEnable : 1
  SOCKSPort : 7892
  SOCKSProxy : ::1
}`;

        const cfg = parseMacScutilProxy(scutilOutput);
        expect(cfg).toEqual({
            http: 'http://127.0.0.1:7890',
            https: 'http://127.0.0.1:7891',
            socks: 'socks5://[::1]:7892',
            all: '',
            pac: 'pac+http://127.0.0.1:7890/pac',
            bypass: ['127.0.0.1', '192.168.0.0/16', '*.local', '<local>'],
        });
        expect(selectProxyFromOsConfig(cfg, 'https://github.com/org/repo')).toBe('http://127.0.0.1:7891');
        expect(selectProxyFromOsConfig(cfg, 'http://example.com/a')).toBe('http://127.0.0.1:7890');
        expect(selectProxyFromOsConfig(cfg, 'http://192.168.1.10/status')).toBe('');
        expect(selectProxyFromOsConfig(cfg, 'http://nas.local/')).toBe('');

        const disabledOutput = `<dictionary> {
  HTTPEnable : 0
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  SOCKSEnable : 0
  ProxyAutoConfigEnable : 0
}`;
        expect(hasConfiguredOsProxy(parseMacScutilProxy(disabledOutput))).toBe(false);
    });

    test('parses standard proxy environment variables and respects NO_PROXY + loopback bypass', () => {
        const cfg = parseEnvProxyConfig({
            HTTP_PROXY: '127.0.0.1:8080',
            HTTPS_PROXY: 'http://127.0.0.1:8443',
            NO_PROXY: 'internal.corp, *.lan',
        });

        expect(selectProxyFromOsConfig(cfg, 'https://api.github.com/')).toBe('http://127.0.0.1:8443');
        expect(selectProxyFromOsConfig(cfg, 'http://example.com/')).toBe('http://127.0.0.1:8080');
        expect(selectProxyFromOsConfig(cfg, 'https://internal.corp/api')).toBe('');
        expect(selectProxyFromOsConfig(cfg, 'https://box.lan/api')).toBe('');
        expect(selectProxyFromOsConfig(cfg, 'http://localhost:8000/')).toBe('');
    });
});

describe('createOsSystemProxyResolver', () => {
    test('prefers proxy environment variables over native OS queries', async () => {
        const execFileImpl = jest.fn(async () => ({
            stdout: 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:9999\r\n',
        }));

        const resolver = createOsSystemProxyResolver({
            platform: 'win32',
            env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
            execFileImpl,
        });

        expect(await resolver('https://github.com/org/repo')).toBe('http://127.0.0.1:7890');
        expect(await resolver.hasActiveProxy()).toBe(true);
        expect(execFileImpl).not.toHaveBeenCalled();
    });

    test('coalesces concurrent OS queries within TTL and picks up live proxy toggles after TTL expiry', async () => {
        let clock = 1000;
        let enabled = true;
        const execFileImpl = jest.fn(async () => ({
            stdout: enabled
                ? 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n'
                : 'ProxyEnable REG_DWORD 0x0\r\nProxyServer REG_SZ 127.0.0.1:7890\r\n',
        }));

        const resolver = createOsSystemProxyResolver({
            platform: 'win32',
            env: {},
            execFileImpl,
            cacheTtlMs: 2000,
            now: () => clock,
        });

        const [first, second] = await Promise.all([
            resolver('https://github.com/a'),
            resolver('https://github.com/b'),
        ]);
        expect(first).toBe('http://127.0.0.1:7890');
        expect(second).toBe('http://127.0.0.1:7890');
        expect(execFileImpl).toHaveBeenCalledTimes(1);
        expect(await resolver.hasActiveProxy()).toBe(true);

        // Toggle proxy off and advance past TTL -> reflects immediately without restart.
        enabled = false;
        clock += 2500;
        expect(await resolver('https://github.com/c')).toBe('');
        expect(await resolver.hasActiveProxy()).toBe(false);
        expect(execFileImpl).toHaveBeenCalledTimes(2);
    });
});
