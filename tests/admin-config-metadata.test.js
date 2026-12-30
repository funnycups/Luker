import { beforeAll, describe, expect, test } from '@jest/globals';
import { RUNTIME_CONFIG_FIELDS, RUNTIME_CONFIG_SECTIONS } from '../src/runtime-config-schema.js';

let getConfigSections;
let getConfigFields;
let extractImportWhitelistHost;
let parseBatchListInput;
let searchConfigFields;
let evaluateConfigSafety;
let resolveHiddenAncestor;
let toModeState;
let fromModeState;

beforeAll(async () => {
    const meta = await import('../public/scripts/admin-config-metadata.js');
    getConfigSections = meta.getConfigSections;
    getConfigFields = meta.getConfigFields;
    extractImportWhitelistHost = meta.extractImportWhitelistHost;
    parseBatchListInput = meta.parseBatchListInput;
    searchConfigFields = meta.searchConfigFields;
    evaluateConfigSafety = meta.evaluateConfigSafety;
    resolveHiddenAncestor = meta.resolveHiddenAncestor;
    toModeState = meta.toModeState;
    fromModeState = meta.fromModeState;
});

describe('admin-config-metadata parity and browser purity', () => {
    test('covers the exact same 6 sections and 80 fields, applyMode, and sensitive flags as backend schema', () => {
        const sections = getConfigSections();
        expect(sections.map(s => s.id)).toEqual(RUNTIME_CONFIG_SECTIONS.map(s => s.id));
        expect(sections).toHaveLength(6);

        const fields = getConfigFields();
        expect(fields).toHaveLength(80);
        expect(fields).toHaveLength(RUNTIME_CONFIG_FIELDS.length);

        const backendByKey = new Map(RUNTIME_CONFIG_FIELDS.map(f => [f.key, f]));
        const frontendKeys = fields.map(f => f.key);
        expect(new Set(frontendKeys).size).toBe(fields.length);
        expect([...frontendKeys].sort()).toEqual([...backendByKey.keys()].sort());

        for (const field of fields) {
            const backend = backendByKey.get(field.key);
            expect(field.section).toBe(backend.section);
            expect(field.applyMode).toBe(backend.applyMode);
            expect(Boolean(field.sensitive)).toBe(Boolean(backend.sensitive));
            expect(field.defaultValue).toEqual(backend.defaultValue);
            expect(Array.isArray(field.dependsOn)).toBe(true);
            expect(typeof field.visible).toBe('function');
            expect(typeof field.label).toBe('string');
            expect(field.label.length).toBeGreaterThan(0);
            expect(typeof field.description).toBe('string');
            expect(field.description.length).toBeGreaterThan(0);
            expect(Array.isArray(field.keywords)).toBe(true);
            expect(typeof field.control).toBe('string');
            expect(typeof field.group).toBe('string');

            for (const depKey of field.dependsOn) {
                expect(backendByKey.has(depKey)).toBe(true);
            }
        }
    });

    test('matches Spec Section 6 special visibility and constraint rules', () => {
        const byKey = new Map(getConfigFields().map(f => [f.key, f]));

        const hostScan = byKey.get('hostWhitelist.scan');
        expect(hostScan.visible({ 'hostWhitelist.enabled': false, 'hostWhitelist.scan': false })).toBe(true);
        expect(hostScan.visible({ 'hostWhitelist.enabled': true, 'hostWhitelist.scan': false })).toBe(true);

        const hostList = byKey.get('hostWhitelist.hosts');
        expect(hostList.visible({ 'hostWhitelist.enabled': false, 'hostWhitelist.scan': false })).toBe(false);
        expect(hostList.visible({ 'hostWhitelist.enabled': false, 'hostWhitelist.scan': true })).toBe(true);
        expect(hostList.visible({ 'hostWhitelist.enabled': true, 'hostWhitelist.scan': false })).toBe(true);

        expect(byKey.get('performance.bundleFrontend').applyMode).toBe('restart');
        expect(byKey.get('performance.requestCompression.timeout').min).toBe(1);
    });
});

describe('extractImportWhitelistHost (Review Focus #1)', () => {
    test('extracts canonical hosts from URLs and bare hostnames', () => {
        expect(extractImportWhitelistHost('HTTPS://Chub.AI./characters/1?a=1')).toEqual({ ok: true, host: 'chub.ai' });
        expect(extractImportWhitelistHost('  http://Files.Catbox.Moe/abc.png#top  ')).toEqual({ ok: true, host: 'files.catbox.moe' });
        expect(extractImportWhitelistHost('cdn.discordapp.com')).toEqual({ ok: true, host: 'cdn.discordapp.com' });
        expect(extractImportWhitelistHost('https://[::1]/card.png')).toEqual({ ok: true, host: '[::1]' });
    });

    test('rejects explicit ports, non-http(s) schemes, credentials, paths on bare hosts, and empty inputs', () => {
        for (const bad of [
            'https://example.com:8443/a.png',
            'https://example.com:443/a.png',
            'http://example.com:80/a.png',
            'https://[::1]:8443/a.png',
            'https://user:pass@example.com/a.png',
            'javascript:alert(1)',
            'ftp://example.com/file',
            'example.com/path',
            'example.com?a=1',
            'example.com:8080',
            '',
            '   ',
            null,
        ]) {
            const result = extractImportWhitelistHost(bad);
            expect(result.ok).toBe(false);
            expect(typeof result.error).toBe('string');
            expect(result.error.length).toBeGreaterThan(0);
        }
    });
});

describe('parseBatchListInput', () => {
    test('splits on commas and newlines, trims, drops empties, and deduplicates preserving order', () => {
        expect(parseBatchListInput('chub.ai, cdn.discordapp.com\nchub.ai\r\n\n raw.githubusercontent.com , ')).toEqual([
            'chub.ai',
            'cdn.discordapp.com',
            'raw.githubusercontent.com',
        ]);
        expect(parseBatchListInput('')).toEqual([]);
        expect(parseBatchListInput(null)).toEqual([]);
    });
});

describe('evaluateConfigSafety (Review Focus #2)', () => {
    test('flags CONFIG_UNSAFE_NO_AUTH when listen is true and all auth layers and securityOverride are false', () => {
        const result = evaluateConfigSafety(
            {
                listen: true,
                whitelistMode: false,
                basicAuthMode: false,
                enableUserAccounts: false,
                'protocol.ipv4': true,
                'protocol.ipv6': false,
            },
            { securityOverride: false },
        );
        expect(result.codes).toEqual(['CONFIG_UNSAFE_NO_AUTH']);
        expect(result.messages).toHaveLength(1);
    });

    test('clears CONFIG_UNSAFE_NO_AUTH when any auth flag or securityOverride is true', () => {
        const base = {
            listen: true,
            whitelistMode: false,
            basicAuthMode: false,
            enableUserAccounts: false,
            'protocol.ipv4': true,
            'protocol.ipv6': false,
        };
        expect(evaluateConfigSafety({ ...base, whitelistMode: true }, { securityOverride: false }).codes).toEqual([]);
        expect(evaluateConfigSafety({ ...base, basicAuthMode: true }, { securityOverride: false }).codes).toEqual([]);
        expect(evaluateConfigSafety({ ...base, enableUserAccounts: true }, { securityOverride: false }).codes).toEqual([]);
        expect(evaluateConfigSafety(base, { securityOverride: true }).codes).toEqual([]);
    });

    test('flags CONFIG_UNSAFE_NO_PROTOCOL only when both protocol.ipv4 and protocol.ipv6 are false', () => {
        expect(evaluateConfigSafety(
            { listen: false, 'protocol.ipv4': false, 'protocol.ipv6': false },
            {},
        ).codes).toEqual(['CONFIG_UNSAFE_NO_PROTOCOL']);

        expect(evaluateConfigSafety(
            { listen: false, 'protocol.ipv4': 'auto', 'protocol.ipv6': false },
            {},
        ).codes).toEqual([]);

        expect(evaluateConfigSafety(
            { listen: false, 'protocol.ipv4': false, 'protocol.ipv6': true },
            {},
        ).codes).toEqual([]);
    });

    test('reports both safety codes when both rules fail simultaneously', () => {
        const result = evaluateConfigSafety(
            {
                listen: true,
                whitelistMode: false,
                basicAuthMode: false,
                enableUserAccounts: false,
                'protocol.ipv4': false,
                'protocol.ipv6': false,
            },
            { securityOverride: false },
        );
        expect(result.codes).toEqual(['CONFIG_UNSAFE_NO_AUTH', 'CONFIG_UNSAFE_NO_PROTOCOL']);
        expect(result.messages).toHaveLength(2);
    });
});

describe('searchConfigFields and resolveHiddenAncestor', () => {
    test('returns empty list for blank queries', () => {
        expect(searchConfigFields('', {})).toEqual([]);
        expect(searchConfigFields('   ', {})).toEqual([]);
    });

    test('matches by raw key, English label, and keywords', () => {
        const byKey = searchConfigFields('whitelistImportDomains', {});
        expect(byKey[0].key).toBe('whitelistImportDomains');
        expect(byKey[0].section).toBe('imports');
        expect(byKey[0].hiddenByKey).toBeNull();

        const byLabel = searchConfigFields('Discreet login', { enableUserAccounts: false });
        const discreetHit = byLabel.find(h => h.key === 'enableDiscreetLogin');
        expect(discreetHit).toBeDefined();
        expect(discreetHit.hiddenByKey).toBe('enableUserAccounts');
        expect(discreetHit.hiddenByLabel).toBeTruthy();

        const byKeyword = searchConfigFields('ssrf', { 'privateAddressWhitelist.mode': false });
        const ssrfHit = byKeyword.find(h => h.key === 'privateAddressWhitelist.allowedRanges');
        expect(ssrfHit).toBeDefined();
        expect(ssrfHit.hiddenByKey).toBe('privateAddressWhitelist.mode');
    });

    test('resolves controlling ancestor across multi-dependency visibility rules', () => {
        expect(resolveHiddenAncestor('thumbnails.quality', { 'thumbnails.enabled': false, 'thumbnails.format': 'png' })).toBe('thumbnails.enabled');
        expect(resolveHiddenAncestor('thumbnails.quality', { 'thumbnails.enabled': true, 'thumbnails.format': 'png' })).toBe('thumbnails.format');
        expect(resolveHiddenAncestor('thumbnails.quality', { 'thumbnails.enabled': true, 'thumbnails.format': 'webp' })).toBeNull();
        expect(resolveHiddenAncestor('thumbnails.quality', { 'thumbnails.enabled': true, 'thumbnails.format': 'jpg' })).toBeNull();

        expect(resolveHiddenAncestor('basicAuthUser.password', { basicAuthMode: true, enableUserAccounts: true, perUserBasicAuth: true })).toBe('perUserBasicAuth');
        expect(resolveHiddenAncestor('basicAuthUser.password', { basicAuthMode: true, enableUserAccounts: false, perUserBasicAuth: true })).toBe('enableUserAccounts');
        expect(resolveHiddenAncestor('basicAuthUser.password', { basicAuthMode: false, perUserBasicAuth: false })).toBe('basicAuthMode');
        expect(resolveHiddenAncestor('basicAuthUser.password', { basicAuthMode: true, perUserBasicAuth: false })).toBeNull();

        expect(resolveHiddenAncestor('hostWhitelist.hosts', { 'hostWhitelist.enabled': false, 'hostWhitelist.scan': false })).toBe('hostWhitelist.enabled');
        expect(resolveHiddenAncestor('hostWhitelist.hosts', { 'hostWhitelist.enabled': false, 'hostWhitelist.scan': true })).toBeNull();
        expect(resolveHiddenAncestor('hostWhitelist.scan', { 'hostWhitelist.enabled': false, 'hostWhitelist.scan': false })).toBeNull();

        expect(resolveHiddenAncestor('listenAddress.ipv4', { listen: true, 'protocol.ipv4': false })).toBe('protocol.ipv4');
        expect(resolveHiddenAncestor('listenAddress.ipv4', { listen: false, 'protocol.ipv4': true })).toBe('listen');
        expect(resolveHiddenAncestor('listenAddress.ipv4', { listen: true, 'protocol.ipv4': 'auto' })).toBeNull();
    });
});

describe('magic-number mode converters', () => {
    const cases = [
        ['sessionTimeout', [-1, 0, 3600]],
        ['ollama.keepAlive', [-1, 0, 300]],
        ['ollama.batchSize', [-1, 0, 512]],
        ['claude.cachingAtDepth', [-1, 0, 4]],
        ['browserLaunch.port', [-1, 0, 9000]],
    ];

    test.each(cases)('round-trips -1, 0, and positive values for %s', (fieldKey, values) => {
        for (const value of values) {
            const state = toModeState(fieldKey, value);
            expect(fromModeState(fieldKey, state)).toBe(value);
        }
    });

    test('maps sentinel values to distinct semantic modes', () => {
        expect(toModeState('sessionTimeout', -1).mode).toBe('never');
        expect(toModeState('sessionTimeout', 0).mode).toBe('session');
        expect(toModeState('sessionTimeout', 60).mode).toBe('custom');

        expect(toModeState('ollama.keepAlive', -1).mode).toBe('forever');
        expect(toModeState('ollama.keepAlive', 0).mode).toBe('unload');
        expect(toModeState('ollama.keepAlive', 120).mode).toBe('custom');

        expect(toModeState('ollama.batchSize', -1).mode).toBe('default');
        expect(toModeState('ollama.batchSize', 512).mode).toBe('custom');

        expect(toModeState('claude.cachingAtDepth', -1).mode).toBe('disabled');
        expect(toModeState('claude.cachingAtDepth', 0)).toEqual({ mode: 'custom', value: 0 });
        expect(toModeState('claude.cachingAtDepth', 3)).toEqual({ mode: 'custom', value: 3 });

        expect(toModeState('browserLaunch.port', -1).mode).toBe('server');
        expect(toModeState('browserLaunch.port', 8080)).toEqual({ mode: 'custom', value: 8080 });
    });

    test('throws on unsupported field key', () => {
        expect(() => toModeState('port', 8000)).toThrow();
        expect(() => fromModeState('port', { mode: 'custom', value: 8000 })).toThrow();
    });
});
