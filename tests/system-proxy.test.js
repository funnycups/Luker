// SPDX-License-Identifier: AGPL-3.0-or-later
import http from 'node:http';
import { describe, test, expect, jest } from '@jest/globals';
import { createRequestProxyAgent } from '../src/request-proxy.js';
import {
    createOsSystemProxyResolver,
    hasConfiguredOsProxy,
    normalizePacProxyUrl,
    normalizeProxyEndpoint,
    parseEnvProxyConfig,
    parseGnomeGsettingsProxy,
    parseKdeKioslavercProxy,
    parseMacScutilProxy,
    parseWindowsInternetSettings,
    queryNativeOsProxyConfig,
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
        expect(perProtoCfg.socks).toBe('socks5h://127.0.0.1:7892');
        expect(selectProxyFromOsConfig(perProtoCfg, 'https://api.github.com/repos')).toBe('http://127.0.0.1:7891');
        expect(selectProxyFromOsConfig(perProtoCfg, 'http://example.com/')).toBe('http://127.0.0.1:7890');

        const socks4Output = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x1',
            '    ProxyServer    REG_SZ    socks4=127.0.0.1:1080',
        ].join('\r\n');
        expect(parseWindowsInternetSettings(socks4Output).socks).toBe('socks4a://127.0.0.1:1080');

        const explicitSocksOutput = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    ProxyEnable    REG_DWORD    0x1',
            '    ProxyServer    REG_SZ    socks=socks5://127.0.0.1:1080',
        ].join('\r\n');
        expect(parseWindowsInternetSettings(explicitSocksOutput).socks).toBe('socks5://127.0.0.1:1080');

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
            socks: 'socks5h://[::1]:7892',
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

    test('enforces lowercase env precedence, HTTP-only vs HTTPS protocol separation, and non-HTTP scheme exclusion', () => {
        const precedenceCfg = parseEnvProxyConfig({
            http_proxy: 'http://127.0.0.1:8001',
            HTTP_PROXY: 'http://127.0.0.1:9001',
            https_proxy: 'http://127.0.0.1:8002',
            HTTPS_PROXY: 'http://127.0.0.1:9002',
            no_proxy: 'lower.internal',
            NO_PROXY: 'upper.internal',
        });
        expect(selectProxyFromOsConfig(precedenceCfg, 'http://example.com/')).toBe('http://127.0.0.1:8001');
        expect(selectProxyFromOsConfig(precedenceCfg, 'https://example.com/')).toBe('http://127.0.0.1:8002');
        expect(selectProxyFromOsConfig(precedenceCfg, 'https://lower.internal/')).toBe('');
        expect(selectProxyFromOsConfig(precedenceCfg, 'https://upper.internal/')).toBe('http://127.0.0.1:8002');

        const httpOnlyWithSocksAll = parseEnvProxyConfig({
            HTTP_PROXY: 'http://127.0.0.1:8080',
            ALL_PROXY: 'socks5://127.0.0.1:1080',
        });
        expect(selectProxyFromOsConfig(httpOnlyWithSocksAll, 'http://example.com/')).toBe('http://127.0.0.1:8080');
        expect(selectProxyFromOsConfig(httpOnlyWithSocksAll, 'https://example.com/')).toBe('socks5://127.0.0.1:1080');
        expect(selectProxyFromOsConfig(httpOnlyWithSocksAll, 'file:///tmp/proxy.pac')).toBe('');
        expect(selectProxyFromOsConfig(httpOnlyWithSocksAll, 'ssh://git@github.com/org/repo.git')).toBe('');
    });

    test('handles macOS scutil port 0, missing port, explicit scheme hosts, and ExcludeSimpleHostnames', () => {
        const edgeScutil = `<dictionary> {
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 0
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 8443
  HTTPSProxy : https://proxy.corp.example
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
}`;
        const cfg = parseMacScutilProxy(edgeScutil);
        expect(cfg.http).toBe('');
        expect(cfg.https).toBe('https://proxy.corp.example:8443');
        expect(cfg.socks).toBe('');
        expect(cfg.bypass).toContain('<local>');
        expect(selectProxyFromOsConfig(cfg, 'https://intranet/dashboard')).toBe('');
        expect(selectProxyFromOsConfig(cfg, 'https://github.com/org/repo')).toBe('https://proxy.corp.example:8443');
    });

    test('parses whitespace-separated Windows per-protocol ProxyServer and localized registry lines', () => {
        const output = [
            'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
            '    User Agent    REG_SZ    Mozilla/4.0 (compatible; MSIE 8.0; Windows NT 10.0; 中文环境)',
            '    ProxyEnable    REG_DWORD    0x00000001',
            '    ProxyServer    REG_SZ    http=127.0.0.1:7890 socks=127.0.0.1:1080',
        ].join('\r\n');
        const cfg = parseWindowsInternetSettings(output);
        expect(cfg.http).toBe('http://127.0.0.1:7890');
        expect(cfg.https).toBe('');
        expect(cfg.socks).toBe('socks5h://127.0.0.1:1080');
        expect(selectProxyFromOsConfig(cfg, 'http://example.com/')).toBe('http://127.0.0.1:7890');
        expect(selectProxyFromOsConfig(cfg, 'https://example.com/')).toBe('socks5h://127.0.0.1:1080');
    });

    test('parses Linux GNOME gsettings and KDE kioslaverc proxy configurations', () => {
        const gnomeManual = [
            'org.gnome.system.proxy mode \'manual\'',
            'org.gnome.system.proxy use-same-proxy false',
            'org.gnome.system.proxy ignore-hosts [\'localhost\', \'127.0.0.0/8\', \'::1\', \'*.corp\']',
            'org.gnome.system.proxy.http host \'127.0.0.1\'',
            'org.gnome.system.proxy.http port 7890',
            'org.gnome.system.proxy.http use-authentication true',
            'org.gnome.system.proxy.http authentication-user \'alice\'',
            'org.gnome.system.proxy.http authentication-password \'p@ss\'',
            'org.gnome.system.proxy.https host \'127.0.0.1\'',
            'org.gnome.system.proxy.https port 7891',
            'org.gnome.system.proxy.socks host \'::1\'',
            'org.gnome.system.proxy.socks port 1080',
        ].join('\n');
        const gnomeCfg = parseGnomeGsettingsProxy(gnomeManual);
        expect(gnomeCfg).toEqual({
            http: 'http://alice:p%40ss@127.0.0.1:7890',
            https: 'http://127.0.0.1:7891',
            socks: 'socks5h://[::1]:1080',
            all: '',
            pac: '',
            bypass: ['localhost', '127.0.0.0/8', '::1', '*.corp'],
        });

        const gnomeAuto = [
            'org.gnome.system.proxy mode \'auto\'',
            'org.gnome.system.proxy autoconfig-url \'http://127.0.0.1:7890/proxy.pac\'',
            'org.gnome.system.proxy ignore-hosts @as []',
        ].join('\n');
        expect(parseGnomeGsettingsProxy(gnomeAuto).pac).toBe('pac+http://127.0.0.1:7890/proxy.pac');

        const kdeManual = [
            '[Proxy Settings]',
            'ProxyType=1',
            'httpProxy=http://127.0.0.1 7890',
            'httpsProxy=127.0.0.1:7891',
            'socksProxy=socks://127.0.0.1:1080',
            'NoProxyFor=localhost,.internal',
            'ReversedException=false',
        ].join('\n');
        expect(parseKdeKioslavercProxy(kdeManual)).toEqual({
            http: 'http://127.0.0.1:7890',
            https: 'http://127.0.0.1:7891',
            socks: 'socks://127.0.0.1:1080',
            all: '',
            pac: '',
            bypass: ['localhost', '.internal'],
        });

        const kdeBareSocks = [
            '[Proxy Settings]',
            'ProxyType=1',
            'socksProxy=127.0.0.1 1080',
        ].join('\n');
        expect(parseKdeKioslavercProxy(kdeBareSocks).socks).toBe('socks5h://127.0.0.1:1080');

        const kdeReversed = [
            '[Proxy Settings]',
            'ProxyType=2',
            'Proxy Config Script=http://127.0.0.1:7890/rules.pac',
            'NoProxyFor=only-this.internal',
            'ReversedException=true',
        ].join('\n');
        const kdeReversedCfg = parseKdeKioslavercProxy(kdeReversed);
        expect(kdeReversedCfg).toEqual({
            http: '',
            https: '',
            socks: '',
            all: '',
            pac: 'pac+http://127.0.0.1:7890/rules.pac',
            bypass: ['only-this.internal'],
            reversedBypass: true,
        });
        expect(selectProxyFromOsConfig(kdeReversedCfg, 'https://only-this.internal/docs')).toBe('pac+http://127.0.0.1:7890/rules.pac');
        expect(selectProxyFromOsConfig(kdeReversedCfg, 'https://github.com/org/repo')).toBe('');
        expect(selectProxyFromOsConfig(kdeReversedCfg, 'http://127.0.0.1:8000/')).toBe('');

        const kdeReversedManual = [
            '[Proxy Settings]',
            'ProxyType=1',
            'httpsProxy=127.0.0.1 7891',
            'NoProxyFor=.corp.internal,10.0.0.0/8',
            'ReversedException=true',
        ].join('\n');
        const kdeReversedManualCfg = parseKdeKioslavercProxy(kdeReversedManual);
        expect(selectProxyFromOsConfig(kdeReversedManualCfg, 'https://git.corp.internal/repo')).toBe('http://127.0.0.1:7891');
        expect(selectProxyFromOsConfig(kdeReversedManualCfg, 'https://10.1.2.3/api')).toBe('http://127.0.0.1:7891');
        expect(selectProxyFromOsConfig(kdeReversedManualCfg, 'https://public.example/api')).toBe('');
        expect(selectProxyFromOsConfig(kdeReversedManualCfg, 'http://localhost:8000/')).toBe('');

        const kdeReversedEmpty = [
            '[Proxy Settings]',
            'ProxyType=1',
            'httpsProxy=127.0.0.1 7891',
            'NoProxyFor=',
            'ReversedException=true',
        ].join('\n');
        const kdeReversedEmptyCfg = parseKdeKioslavercProxy(kdeReversedEmpty);
        expect(kdeReversedEmptyCfg).toEqual({
            http: '',
            https: 'http://127.0.0.1:7891',
            socks: '',
            all: '',
            pac: '',
            bypass: [],
            reversedBypass: true,
        });
        expect(selectProxyFromOsConfig(kdeReversedEmptyCfg, 'https://public.example/api')).toBe('');
        expect(selectProxyFromOsConfig(kdeReversedEmptyCfg, 'https://internal.corp/api')).toBe('');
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

    test('invokes /usr/sbin/scutil on macOS, returns null for expected absence, and propagates unexpected query errors', async () => {
        const calls = [];
        const darwinCfg = await queryNativeOsProxyConfig({
            platform: 'darwin',
            execFileImpl: async (file, args) => {
                calls.push([file, args]);
                return { stdout: '<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n}\n' };
            },
        });
        expect(calls).toEqual([['/usr/sbin/scutil', ['--proxy']]]);
        expect(darwinCfg?.http).toBe('http://127.0.0.1:7890');

        await expect(queryNativeOsProxyConfig({
            platform: 'darwin',
            execFileImpl: async () => {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' });
            },
        })).resolves.toBeNull();

        await expect(queryNativeOsProxyConfig({
            platform: 'darwin',
            execFileImpl: async () => {
                throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
            },
        })).rejects.toThrow(/permission denied/);
    });

    test('invalidates in-flight OS queries on clearCache and preserves prior cache on transient OS query failures', async () => {
        let clock = 1000;
        let releaseFirst;
        const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
        let callCount = 0;

        const execFileImpl = jest.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
                await firstGate;
                return { stdout: 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7001\r\n' };
            }
            if (callCount === 2) {
                return { stdout: 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7002\r\n' };
            }
            throw Object.assign(new Error('registry busy'), { code: 'EBUSY' });
        });

        const resolver = createOsSystemProxyResolver({
            platform: 'win32',
            env: {},
            execFileImpl,
            cacheTtlMs: 2000,
            now: () => clock,
        });

        const firstPromise = resolver('https://github.com/one');
        resolver.clearCache();
        const secondPromise = resolver('https://github.com/two');
        expect(await secondPromise).toBe('http://127.0.0.1:7002');

        releaseFirst();
        await firstPromise;
        // Stale first query must not overwrite the post-clearCache second result.
        expect(await resolver('https://github.com/three')).toBe('http://127.0.0.1:7002');

        // Advance past TTL and trigger transient failure -> logs console.error and preserves 7002 cache.
        clock += 5000;
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(await resolver('https://github.com/four')).toBe('http://127.0.0.1:7002');
            expect(errSpy).toHaveBeenCalled();
        } finally {
            errSpy.mockRestore();
        }
    });

    test('queries GNOME gsettings and KDE kioslaverc on Linux according to desktop session and propagates unexpected errors', async () => {
        const gnomeCfg = await queryNativeOsProxyConfig({
            platform: 'linux',
            env: { XDG_CURRENT_DESKTOP: 'GNOME' },
            execFileImpl: async (file, args) => {
                expect(file).toBe('gsettings');
                expect(args).toEqual(['list-recursively', 'org.gnome.system.proxy']);
                return {
                    stdout: [
                        'org.gnome.system.proxy mode \'manual\'',
                        'org.gnome.system.proxy use-same-proxy true',
                        'org.gnome.system.proxy.http host \'127.0.0.1\'',
                        'org.gnome.system.proxy.http port 7890',
                    ].join('\n'),
                };
            },
            fsImpl: {
                promises: {
                    readFile: async () => {
                        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
                    },
                },
            },
        });
        expect(gnomeCfg?.http).toBe('http://127.0.0.1:7890');
        expect(gnomeCfg?.https).toBe('http://127.0.0.1:7890');

        const kdeCfg = await queryNativeOsProxyConfig({
            platform: 'linux',
            env: { XDG_CURRENT_DESKTOP: 'KDE', XDG_CONFIG_HOME: '/tmp/kde-config' },
            execFileImpl: async () => {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' });
            },
            fsImpl: {
                promises: {
                    readFile: async (filePath) => {
                        expect(filePath).toContain('kioslaverc');
                        return '[Proxy Settings]\nProxyType=1\nhttpsProxy=127.0.0.1 7891\n';
                    },
                },
            },
        });
        expect(kdeCfg?.https).toBe('http://127.0.0.1:7891');

        await expect(queryNativeOsProxyConfig({
            platform: 'linux',
            env: { XDG_CURRENT_DESKTOP: 'KDE', XDG_CONFIG_HOME: '/tmp/kde-config' },
            execFileImpl: async () => {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' });
            },
            fsImpl: {
                promises: {
                    readFile: async () => {
                        throw Object.assign(new Error('kioslaverc unreadable'), { code: 'EACCES' });
                    },
                },
            },
        })).rejects.toThrow(/kioslaverc unreadable/);
    });

    test('parses GNOME manual proxy under schema default http.enabled=false and KDE immutable section headers', () => {
        const gnomeSchemaDefaults = [
            'org.gnome.system.proxy mode \'manual\'',
            'org.gnome.system.proxy use-same-proxy true',
            'org.gnome.system.proxy ignore-hosts [\'localhost\', \'corp\\\\\', \'*.lan\']',
            'org.gnome.system.proxy.http enabled false',
            'org.gnome.system.proxy.http host \'127.0.0.1\'',
            'org.gnome.system.proxy.http port 7890',
            'org.gnome.system.proxy.https host \'\'',
            'org.gnome.system.proxy.https port 0',
        ].join('\n');
        const parsedDefaultSame = parseGnomeGsettingsProxy(gnomeSchemaDefaults);
        expect(parsedDefaultSame.http).toBe('http://127.0.0.1:7890');
        expect(parsedDefaultSame.https).toBe('http://127.0.0.1:7890');
        expect(parsedDefaultSame.bypass).toEqual(['localhost', 'corp\\', '*.lan']);

        const gnomeSeparateHttps = [
            'org.gnome.system.proxy mode \'manual\'',
            'org.gnome.system.proxy use-same-proxy true',
            'org.gnome.system.proxy.http enabled false',
            'org.gnome.system.proxy.http host \'127.0.0.1\'',
            'org.gnome.system.proxy.http port 7890',
            'org.gnome.system.proxy.https host \'127.0.0.1\'',
            'org.gnome.system.proxy.https port 7891',
        ].join('\n');
        const parsedSeparate = parseGnomeGsettingsProxy(gnomeSeparateHttps);
        expect(parsedSeparate.http).toBe('http://127.0.0.1:7890');
        expect(parsedSeparate.https).toBe('http://127.0.0.1:7891');

        const kdeImmutable = [
            '[Proxy Settings][$i]',
            'ProxyType=1',
            'httpsProxy=127.0.0.1 7891',
            'NoProxyFor=localhost,.corp',
        ].join('\n');
        expect(parseKdeKioslavercProxy(kdeImmutable)).toEqual({
            http: '',
            https: 'http://127.0.0.1:7891',
            socks: '',
            all: '',
            pac: '',
            bypass: ['localhost', '.corp'],
        });

        const kdeEnvType = [
            '[Proxy Settings]',
            'ProxyType=4',
            'httpProxy=http_proxy',
            'NoProxyFor=no_proxy',
        ].join('\n');
        expect(parseKdeKioslavercProxy(kdeEnvType)).toEqual({
            http: '',
            https: '',
            socks: '',
            all: '',
            pac: '',
            bypass: [],
        });
    });

    test('applies NO_PROXY environment bypass rules when proxy endpoints come from native OS settings', async () => {
        const execFileImpl = jest.fn(async () => ({
            stdout: 'ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ 127.0.0.1:7890\r\nProxyOverride REG_SZ *.local\r\n',
        }));

        const resolver = createOsSystemProxyResolver({
            platform: 'win32',
            env: { NO_PROXY: 'internal.corp, 10.0.0.0/8' },
            execFileImpl,
        });

        expect(await resolver('https://github.com/org/repo')).toBe('http://127.0.0.1:7890');
        expect(await resolver('https://api.internal.corp/v1')).toBe('');
        expect(await resolver('http://10.1.2.3/health')).toBe('');
        expect(await resolver('http://printer.local/')).toBe('');
        expect(await resolver.hasActiveProxy()).toBe(true);

        const wildcardBypassResolver = createOsSystemProxyResolver({
            platform: 'win32',
            env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '*' },
            execFileImpl,
        });
        expect(await wildcardBypassResolver('https://github.com/org/repo')).toBe('');
        expect(await wildcardBypassResolver.hasActiveProxy()).toBe(false);

        const kdeReversedEmptyResolver = createOsSystemProxyResolver({
            platform: 'linux',
            env: { XDG_CURRENT_DESKTOP: 'KDE', XDG_CONFIG_HOME: '/tmp/kde-config' },
            execFileImpl: async () => {
                throw Object.assign(new Error('not found'), { code: 'ENOENT' });
            },
            fsImpl: {
                promises: {
                    readFile: async () => '[Proxy Settings]\nProxyType=1\nhttpsProxy=127.0.0.1 7891\nNoProxyFor=\nReversedException=true\n',
                },
            },
        });
        expect(await kdeReversedEmptyResolver('https://github.com/org/repo')).toBe('');
        expect(await kdeReversedEmptyResolver.hasActiveProxy()).toBe(false);
    });

    test('percent-encodes literal % in GNOME proxy credentials so proxy agents do not throw URIError', async () => {
        const rawUser = ['corp', 'user%name'].join('-');
        const rawPass = ['100%safe', 'p%40ss'].join('!');
        let receivedProxyAuth = '';
        const proxyServer = http.createServer((req, res) => {
            receivedProxyAuth = String(req.headers['proxy-authorization'] || '');
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('authed-ok');
        });
        await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
        const proxyPort = proxyServer.address().port;

        try {
            const gnomeOutput = [
                'org.gnome.system.proxy mode \'manual\'',
                'org.gnome.system.proxy.http host \'127.0.0.1\'',
                `org.gnome.system.proxy.http port ${proxyPort}`,
                'org.gnome.system.proxy.http use-authentication true',
                `org.gnome.system.proxy.http authentication-user '${rawUser}'`,
                `org.gnome.system.proxy.http authentication-password '${rawPass}'`,
            ].join('\n');

            const parsed = parseGnomeGsettingsProxy(gnomeOutput);
            expect(parsed.http).not.toBe('');

            const agent = createRequestProxyAgent(parsed.http);
            const body = await new Promise((resolve, reject) => {
                http.get('http://api.example.invalid/v1/models', { agent }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                }).on('error', reject);
            });
            expect(body).toBe('authed-ok');
            const expectedBasic = `Basic ${Buffer.from(`${rawUser}:${rawPass}`).toString('base64')}`;
            expect(receivedProxyAuth).toBe(expectedBasic);
        } finally {
            await new Promise((resolve) => proxyServer.close(resolve));
        }
    });
});
