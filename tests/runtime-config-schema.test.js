import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '@jest/globals';
import { proxies } from 'proxy-agent';
import yaml from 'yaml';
import {
    SUPPORTED_PROXY_PROTOCOLS,
    validateSupportedProxyUrl,
} from '../src/request-proxy.js';
import {
    RUNTIME_CONFIG_FIELDS,
    RUNTIME_CONFIG_FIELD_MAP,
    RUNTIME_CONFIG_SECTIONS,
    normalizeDiskValue,
    validateCrossFieldRules,
    validateFieldValue,
} from '../src/runtime-config-schema.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getAtPath(obj, segments) {
    let current = obj;
    for (const seg of segments) {
        if (current === null || current === undefined || typeof current !== 'object') {
            return undefined;
        }
        current = current[seg];
    }
    return current;
}

describe('request-proxy shared validator exports', () => {
    test('SUPPORTED_PROXY_PROTOCOLS mirrors proxy-agent proxies map and is frozen', () => {
        expect(Object.isFrozen(SUPPORTED_PROXY_PROTOCOLS)).toBe(true);
        expect([...SUPPORTED_PROXY_PROTOCOLS].sort()).toEqual(Object.keys(proxies).sort());
    });

    test('validateSupportedProxyUrl trims valid proxy URLs and rejects unsupported or malformed ones', () => {
        expect(validateSupportedProxyUrl('  http://127.0.0.1:7890  ')).toBe('http://127.0.0.1:7890');
        expect(validateSupportedProxyUrl('socks5h://127.0.0.1:1080')).toBe('socks5h://127.0.0.1:1080');
        expect(validateSupportedProxyUrl('pac+https://example.com/proxy.pac')).toBe('pac+https://example.com/proxy.pac');
        expect(validateSupportedProxyUrl('pac://example.com/proxy.pac')).toBe('');
        expect(validateSupportedProxyUrl('ftp://bad')).toBe('');
        expect(validateSupportedProxyUrl('not-a-url')).toBe('');
        expect(validateSupportedProxyUrl('')).toBe('');
    });
});

describe('runtime-config-schema metadata invariants', () => {
    const defaultConfigYaml = yaml.parse(
        fs.readFileSync(path.join(REPO_ROOT, 'default', 'config.yaml'), 'utf8'),
    );

    test('sections match expected order', () => {
        expect(RUNTIME_CONFIG_SECTIONS.map(section => section.id)).toEqual([
            'imports',
            'network',
            'security',
            'extensions',
            'providers',
            'performance',
        ]);
    });

    test('contains all 80 unique managed fields matching default/config.yaml and passing validation', () => {
        const sectionIds = new Set(RUNTIME_CONFIG_SECTIONS.map(section => section.id));
        const seenKeys = new Set();

        expect(RUNTIME_CONFIG_FIELDS).toHaveLength(80);
        expect(RUNTIME_CONFIG_FIELD_MAP.size).toBe(80);
        expect(RUNTIME_CONFIG_FIELD_MAP.get('nanogpt.useDirectApi')).toMatchObject({
            key: 'nanogpt.useDirectApi',
            path: ['nanogpt', 'useDirectApi'],
            section: 'providers',
            type: 'boolean',
            defaultValue: false,
            applyMode: 'restart',
        });

        for (const field of RUNTIME_CONFIG_FIELDS) {
            expect(seenKeys.has(field.key)).toBe(false);
            seenKeys.add(field.key);
            expect(RUNTIME_CONFIG_FIELD_MAP.get(field.key)).toBe(field);
            expect(sectionIds.has(field.section)).toBe(true);
            expect(field.path).toEqual(field.key.split('.'));
            expect(['live', 'restart']).toContain(field.applyMode);

            const yamlDefault = getAtPath(defaultConfigYaml, field.path);
            expect(field.defaultValue).toEqual(yamlDefault);

            const validation = validateFieldValue(field, field.defaultValue);
            expect({ key: field.key, validation }).toEqual({
                key: field.key,
                validation: expect.objectContaining({ ok: true }),
            });
        }
    });

    test('marks only basicAuthUser.password and requestProxy.url as sensitive', () => {
        const sensitiveKeys = RUNTIME_CONFIG_FIELDS
            .filter(field => field.sensitive)
            .map(field => field.key)
            .sort();
        expect(sensitiveKeys).toEqual(['basicAuthUser.password', 'requestProxy.url']);
    });

    test('defines expected cliFlags metadata for CLI-overridable fields', () => {
        const cliMap = Object.fromEntries(
            RUNTIME_CONFIG_FIELDS
                .filter(field => Array.isArray(field.cliFlags) && field.cliFlags.length > 0)
                .map(field => [field.key, field.cliFlags]),
        );

        expect(cliMap).toEqual({
            'requestProxy.enabled': ['--requestProxyEnabled'],
            'requestProxy.url': ['--requestProxyUrl'],
            'requestProxy.bypass': ['--requestProxyBypass'],
            listen: ['--listen'],
            port: ['--port'],
            'protocol.ipv4': ['--enableIPv4'],
            'protocol.ipv6': ['--enableIPv6'],
            'listenAddress.ipv4': ['--listenAddressIPv4'],
            'listenAddress.ipv6': ['--listenAddressIPv6'],
            'browserLaunch.enabled': ['--browserLaunchEnabled', '--autorun'],
            'browserLaunch.hostname': ['--browserLaunchHostname', '--autorunHostname'],
            'browserLaunch.port': ['--browserLaunchPort', '--autorunPortOverride'],
            'browserLaunch.avoidLocalhost': ['--browserLaunchAvoidLocalhost', '--avoidLocalhost'],
            whitelistMode: ['--whitelist'],
            basicAuthMode: ['--basicAuthMode'],
        });
    });
});

describe('validateFieldValue strict validation', () => {
    const field = key => RUNTIME_CONFIG_FIELD_MAP.get(key);

    test('whitelistImportDomains normalizes and deduplicates valid hosts and rejects invalid inputs', () => {
        const target = field('whitelistImportDomains');
        expect(validateFieldValue(target, ['localhost', 'Chub.AI.', 'chub.ai', ' [::1] '])).toEqual({
            ok: true,
            value: ['localhost', 'chub.ai', '[::1]'],
        });

        for (const bad of [
            ['https://example.com/card.png'],
            ['example.com:8443'],
            ['javascript:alert(1)'],
            [''],
            [123],
            'localhost',
            null,
            {},
        ]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }
    });

    test('requestProxy.url accepts all proxy-agent protocols and empty string, rejects invalid URLs', () => {
        const target = field('requestProxy.url');
        expect(validateFieldValue(target, '')).toEqual({ ok: true, value: '' });
        expect(validateFieldValue(target, '   ')).toEqual({ ok: true, value: '' });

        for (const okUrl of [
            'http://127.0.0.1:8080',
            'https://proxy.example.com:8443',
            'socks://127.0.0.1:1080',
            'socks4://127.0.0.1:1080',
            'socks4a://127.0.0.1:1080',
            'socks5://user:pass@127.0.0.1:1080',
            'socks5h://127.0.0.1:1080',
            'pac+http://example.com/proxy.pac',
            'pac+https://example.com/proxy.pac',
            'pac+file:///tmp/proxy.pac',
            'pac+data:text/plain,x',
            'pac+ftp://example.com/proxy.pac',
        ]) {
            expect(validateFieldValue(target, okUrl)).toEqual({ ok: true, value: okUrl });
        }

        for (const badUrl of [
            'pac://example.com/proxy.pac',
            'ftp://bad',
            'not-a-url',
            'http://',
            123,
            null,
            false,
        ]) {
            expect(validateFieldValue(target, badUrl).ok).toBe(false);
        }
    });

    test('trustedProxies accepts IP patterns and the all-proxies wildcard and rejects invalid entries', () => {
        const target = field('forwardedHeaders.trustedProxies');
        expect(validateFieldValue(target, ['127.0.0.1', '::1', '10.0.0.0/8', '*'])).toEqual({
            ok: true,
            value: ['127.0.0.1', '::1', '10.0.0.0/8', '*'],
        });

        for (const bad of [['bad'], [''], [42], '127.0.0.1', null]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }
    });

    test('uploads.maxFileSizeMb accepts non-negative integer megabytes', () => {
        const target = field('uploads.maxFileSizeMb');
        expect(validateFieldValue(target, 0)).toEqual({ ok: true, value: 0 });
        expect(validateFieldValue(target, 500)).toEqual({ ok: true, value: 500 });
        for (const bad of [-1, 1.5, '500', null]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }
    });

    test('requestProxy.bypass trims and deduplicates entries and rejects whitespace or empty items', () => {
        const target = field('requestProxy.bypass');
        expect(validateFieldValue(target, [' localhost ', '*.local', 'localhost', '10.0.0.0/8', '<local>'])).toEqual({
            ok: true,
            value: ['localhost', '*.local', '10.0.0.0/8', '<local>'],
        });

        for (const bad of [[''], ['a b'], [123], 'localhost', null]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }
    });

    test('ipPatternList accepts IPv4, IPv6, CIDR, ranges, wildcards and rejects invalid strings', () => {
        for (const key of ['whitelist', 'privateAddressWhitelist.allowedRanges']) {
            const target = field(key);
            expect(validateFieldValue(target, [
                '127.0.0.1',
                '::1',
                '127.0.0.0/8',
                '2001:db8::/32',
                '192.168.1.*',
                '192.168.1.1-192.168.1.10',
                ' 127.0.0.1 ',
            ])).toEqual({
                ok: true,
                value: [
                    '127.0.0.1',
                    '::1',
                    '127.0.0.0/8',
                    '2001:db8::/32',
                    '192.168.1.*',
                    '192.168.1.1-192.168.1.10',
                ],
            });

            for (const bad of [['bad'], ['999.999.999.999'], [''], ['*'], ['10.0.0.2-10.0.0.1'], [42], '127.0.0.1']) {
                expect(validateFieldValue(target, bad).ok).toBe(false);
            }
        }
    });

    test('hostPatternList accepts domains and leading-dot subdomain patterns and rejects invalid syntax', () => {
        const target = field('hostWhitelist.hosts');
        expect(validateFieldValue(target, ['Example.COM', '.trycloudflare.com', '.TryCloudflare.COM', 'example.com.'])).toEqual({
            ok: true,
            value: ['example.com', '.trycloudflare.com'],
        });

        for (const bad of [
            ['https://example.com'],
            ['example.com:8080'],
            ['example.com/path'],
            ['bad host'],
            ['.'],
            ['..example.com'],
            ['example..com'],
            [''],
            [123],
            'example.com',
        ]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }
    });

    test('enforces numeric bounds without clamping or string coercion', () => {
        expect(validateFieldValue(field('port'), 1)).toEqual({ ok: true, value: 1 });
        expect(validateFieldValue(field('port'), 65535)).toEqual({ ok: true, value: 65535 });
        for (const bad of [0, -1, 65536, 1.5, '8000', NaN, Infinity]) {
            expect(validateFieldValue(field('port'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('browserLaunch.port'), -1)).toEqual({ ok: true, value: -1 });
        expect(validateFieldValue(field('browserLaunch.port'), 1)).toEqual({ ok: true, value: 1 });
        expect(validateFieldValue(field('browserLaunch.port'), 65535)).toEqual({ ok: true, value: 65535 });
        for (const bad of [0, -2, 65536, 1.5]) {
            expect(validateFieldValue(field('browserLaunch.port'), bad).ok).toBe(false);
        }

        for (const key of ['sessionTimeout', 'ollama.keepAlive']) {
            expect(validateFieldValue(field(key), -1)).toEqual({ ok: true, value: -1 });
            expect(validateFieldValue(field(key), 0)).toEqual({ ok: true, value: 0 });
            expect(validateFieldValue(field(key), 3600)).toEqual({ ok: true, value: 3600 });
            for (const bad of [-2, 1.5, '0']) {
                expect(validateFieldValue(field(key), bad).ok).toBe(false);
            }
        }

        expect(validateFieldValue(field('ollama.batchSize'), -1)).toEqual({ ok: true, value: -1 });
        expect(validateFieldValue(field('ollama.batchSize'), 128)).toEqual({ ok: true, value: 128 });
        for (const bad of [0, -2, 1.5]) {
            expect(validateFieldValue(field('ollama.batchSize'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('claude.cachingAtDepth'), -1)).toEqual({ ok: true, value: -1 });
        expect(validateFieldValue(field('claude.cachingAtDepth'), 0)).toEqual({ ok: true, value: 0 });
        expect(validateFieldValue(field('claude.cachingAtDepth'), 4)).toEqual({ ok: true, value: 4 });
        expect(validateFieldValue(field('claude.cachingAtDepth'), -2).ok).toBe(false);

        expect(validateFieldValue(field('gemini.cacheKeepRecentTurns'), 1)).toEqual({ ok: true, value: 1 });
        for (const bad of [0, -1, 1.5]) {
            expect(validateFieldValue(field('gemini.cacheKeepRecentTurns'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('thumbnails.quality'), 1)).toEqual({ ok: true, value: 1 });
        expect(validateFieldValue(field('thumbnails.quality'), 100)).toEqual({ ok: true, value: 100 });
        for (const bad of [0, 101, -1, 50.5]) {
            expect(validateFieldValue(field('thumbnails.quality'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('performance.requestCompression.timeout'), 1)).toEqual({ ok: true, value: 1 });
        for (const bad of [0, -1, 1.5]) {
            expect(validateFieldValue(field('performance.requestCompression.timeout'), bad).ok).toBe(false);
        }
    });

    test('byteSizeOrZero validates zero, integers, strict unit suffixes, and allowAuto only where permitted', () => {
        const target = field('performance.memoryCacheCapacity');
        expect(validateFieldValue(target, 'auto')).toEqual({ ok: true, value: 'auto' });
        expect(validateFieldValue(target, ' AUTO ')).toEqual({ ok: true, value: 'auto' });
        expect(validateFieldValue(target, '0')).toEqual({ ok: true, value: '0' });
        expect(validateFieldValue(target, 0)).toEqual({ ok: true, value: 0 });
        expect(validateFieldValue(target, 1024)).toEqual({ ok: true, value: 1024 });
        expect(validateFieldValue(target, '100mb')).toEqual({ ok: true, value: '100mb' });
        expect(validateFieldValue(target, '256kb')).toEqual({ ok: true, value: '256kb' });
        expect(validateFieldValue(target, '1.5mb')).toEqual({ ok: true, value: '1.5mb' });
        expect(validateFieldValue(target, ' 10 mb ')).toEqual({ ok: true, value: '10 mb' });
        expect(validateFieldValue(target, '0b')).toEqual({ ok: true, value: '0b' });

        for (const bad of ['-5mb', '-0', -1, 1.5, 'not-a-size', '10x', '10MiB', '1.5', '1.5b', '10\tmb', '10\nmb', '10\u00a0mb', '10\tb', '', '   ', null, true, NaN, Infinity]) {
            expect(validateFieldValue(target, bad).ok).toBe(false);
        }

        // Fields without constraints.allowAuto must still reject "auto".
        expect(validateFieldValue(field('performance.requestCompression.minPayloadSize'), 'auto').ok).toBe(false);
    });

    test('enforces strict types for boolean, tribool, enum, and nonEmpty string fields', () => {
        expect(validateFieldValue(field('listen'), true)).toEqual({ ok: true, value: true });
        for (const bad of ['true', 1, null, undefined]) {
            expect(validateFieldValue(field('listen'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('protocol.ipv4'), true)).toEqual({ ok: true, value: true });
        expect(validateFieldValue(field('protocol.ipv4'), false)).toEqual({ ok: true, value: false });
        expect(validateFieldValue(field('protocol.ipv4'), 'auto')).toEqual({ ok: true, value: 'auto' });
        for (const bad of ['true', 'false', 'AUTO', 1, null]) {
            expect(validateFieldValue(field('protocol.ipv4'), bad).ok).toBe(false);
        }

        expect(validateFieldValue(field('logging.minLogLevel'), 2)).toEqual({ ok: true, value: 2 });
        expect(validateFieldValue(field('logging.minLogLevel'), '2').ok).toBe(false);
        expect(validateFieldValue(field('logging.minLogLevel'), 4).ok).toBe(false);

        expect(validateFieldValue(field('gemini.image.personGeneration'), '')).toEqual({ ok: true, value: '' });
        expect(validateFieldValue(field('gemini.image.personGeneration'), null).ok).toBe(false);

        expect(validateFieldValue(field('browserLaunch.hostname'), ' auto ')).toEqual({ ok: true, value: 'auto' });
        expect(validateFieldValue(field('browserLaunch.hostname'), '   ').ok).toBe(false);
        expect(validateFieldValue(field('browserLaunch.hostname'), 123).ok).toBe(false);
    });
});

describe('normalizeDiskValue', () => {
    const field = key => RUNTIME_CONFIG_FIELD_MAP.get(key);

    test('returns cloned default value when key is omitted or null', () => {
        const listField = field('whitelistImportDomains');
        const first = normalizeDiskValue(listField, undefined);
        const second = normalizeDiskValue(listField, null);

        expect(first).toEqual(listField.defaultValue);
        expect(second).toEqual(listField.defaultValue);
        expect(first).not.toBe(listField.defaultValue);
        expect(first).not.toBe(second);
    });

    test('normalizes valid disk values and preserves empty string or unexpected corrupted types', () => {
        expect(normalizeDiskValue(field('whitelistImportDomains'), ['localhost', 'Chub.AI.', 'chub.ai'])).toEqual([
            'localhost',
            'chub.ai',
        ]);
        expect(normalizeDiskValue(field('protocol.ipv4'), 'true')).toBe(true);
        expect(normalizeDiskValue(field('protocol.ipv4'), ' TRUE ')).toBe(true);
        expect(normalizeDiskValue(field('protocol.ipv6'), 'false')).toBe(false);
        expect(normalizeDiskValue(field('protocol.ipv6'), ' False ')).toBe(false);
        expect(normalizeDiskValue(field('protocol.ipv6'), 'auto')).toBe('auto');
        expect(normalizeDiskValue(field('protocol.ipv6'), ' AUTO ')).toBe('auto');
        expect(normalizeDiskValue(field('protocol.ipv6'), 'maybe')).toBe('maybe');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), ' auto ')).toBe('auto');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), ' AUTO ')).toBe('auto');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), 0)).toBe('0');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), -0)).toBe('0');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), 1024)).toBe('1024');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), ' 100mb ')).toBe('100mb');
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), -1)).toBe(-1);
        expect(normalizeDiskValue(field('performance.memoryCacheCapacity'), 1.5)).toBe(1.5);
        expect(normalizeDiskValue(field('hostWhitelist.hosts'), ['Example.COM', '.Sub.Example.COM'])).toEqual([
            'example.com',
            '.sub.example.com',
        ]);
        expect(normalizeDiskValue(field('gemini.image.personGeneration'), '')).toBe('');
        expect(normalizeDiskValue(field('port'), 'not-a-port')).toBe('not-a-port');
        expect(normalizeDiskValue(field('whitelistImportDomains'), 'not-an-array')).toBe('not-an-array');
    });
});

describe('validateCrossFieldRules', () => {
    test('requires valid non-empty requestProxy.url only when requestProxy.enabled is true', () => {
        expect(validateCrossFieldRules({
            'requestProxy.enabled': false,
            'requestProxy.url': '',
        })).toEqual({});

        expect(validateCrossFieldRules({
            'requestProxy.enabled': true,
            'requestProxy.url': '',
        })).toHaveProperty(['requestProxy.url']);

        expect(validateCrossFieldRules({
            'requestProxy.enabled': true,
            'requestProxy.url': 'pac://example.com/proxy.pac',
        })).toHaveProperty(['requestProxy.url']);

        expect(validateCrossFieldRules({
            'requestProxy.enabled': true,
            'requestProxy.url': 'socks5h://127.0.0.1:1080',
        })).toEqual({});
    });

    test('requires non-empty listenAddress for enabled protocols when listen is true', () => {
        expect(validateCrossFieldRules({
            listen: false,
            'protocol.ipv4': true,
            'protocol.ipv6': true,
            'listenAddress.ipv4': '',
            'listenAddress.ipv6': '',
        })).toEqual({});

        const errors = validateCrossFieldRules({
            listen: true,
            'protocol.ipv4': 'auto',
            'protocol.ipv6': true,
            'listenAddress.ipv4': '   ',
            'listenAddress.ipv6': '',
        });
        expect(errors).toHaveProperty(['listenAddress.ipv4']);
        expect(errors).toHaveProperty(['listenAddress.ipv6']);

        expect(validateCrossFieldRules({
            listen: true,
            'protocol.ipv4': false,
            'protocol.ipv6': true,
            'listenAddress.ipv4': '',
            'listenAddress.ipv6': '[::]',
        })).toEqual({});
    });
});
