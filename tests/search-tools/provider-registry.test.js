import { describe, test, expect, beforeAll } from '@jest/globals';

process.env.SILLYTAVERN_ALLOWKEYSEXPOSURE = 'false';

let SEARCH_PROVIDERS;
let normalizeProviderConfig;
let normalizeProviderSettings;
let serverIds;
let serverSecrets;

beforeAll(async () => {
    ({ SEARCH_PROVIDERS, normalizeProviderConfig, normalizeProviderSettings } = await import('../../public/scripts/extensions/search-tools/providers.js'));
    ({ SEARCH_PROVIDER_IDS: serverIds } = await import('../../src/endpoints/search.js'));
    ({ SECRET_KEYS: serverSecrets } = await import('../../src/endpoints/secrets.js'));
});

describe('SEARCH_PROVIDERS', () => {
    test('has the exact id set the server exposes', () => {
        const clientIds = SEARCH_PROVIDERS.map(p => p.id).sort();
        expect(clientIds).toEqual([...serverIds].sort());
    });

    test('ids are unique and each descriptor is well-formed', () => {
        const ids = SEARCH_PROVIDERS.map(p => p.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const p of SEARCH_PROVIDERS) {
            expect(typeof p.label).toBe('string');
            expect(Array.isArray(p.fields)).toBe(true);
            for (const f of p.fields) {
                expect(['select', 'text', 'number', 'checkbox']).toContain(f.type);
                if (f.type === 'select') {
                    expect(f.options.some(([v]) => v === f.default)).toBe(true);
                }
            }
        }
    });

    test('every secretKey is a real server SECRET_KEYS value', () => {
        const known = new Set(Object.values(serverSecrets));
        for (const p of SEARCH_PROVIDERS) {
            if (p.secretKey) {
                expect(known.has(p.secretKey)).toBe(true);
            }
        }
    });

    test('vendors with a chat API use dedicated search secret slots', () => {
        const deepseek = SEARCH_PROVIDERS.find(p => p.id === 'deepseek');
        expect(deepseek.secretKey).toBe('api_key_deepseek_search');
        const zai = SEARCH_PROVIDERS.find(p => p.id === 'zai');
        expect(zai.secretKey).toBe('api_key_zai_search');
    });

    test('safe search is present only where the provider supports it', () => {
        const withSafe = SEARCH_PROVIDERS.filter(p => p.fields.some(f => f.key === 'safeSearch')).map(p => p.id).sort();
        expect(withSafe).toEqual(['brave', 'ddg', 'exa', 'searxng', 'serpapi', 'tavily']);
    });
});

describe('legacy safeSearch fallback', () => {
    test('a legacy top-level value seeds the three original providers', () => {
        const out = normalizeProviderSettings(undefined, { safeSearch: 'strict' });
        expect(out.ddg.safeSearch).toBe('strict');
        expect(out.searxng.safeSearch).toBe('strict');
        expect(out.brave.safeSearch).toBe('strict');
    });

    test('added providers keep their field default instead of the legacy value', () => {
        const out = normalizeProviderSettings(undefined, { safeSearch: 'strict' });
        expect(out.tavily.safeSearch).toBe('moderate');
        expect(out.exa.safeSearch).toBe('moderate');
        expect(out.serpapi.safeSearch).toBe('moderate');
    });

    test('an explicit per-provider value wins over the legacy value', () => {
        const out = normalizeProviderSettings(
            { ddg: { safeSearch: 'off' }, searxng: { safeSearch: 'off' }, brave: { safeSearch: 'off' } },
            { safeSearch: 'strict' },
        );
        expect(out.ddg.safeSearch).toBe('off');
        expect(out.searxng.safeSearch).toBe('off');
        expect(out.brave.safeSearch).toBe('off');
    });

    test('the legacy value only fills providers with no persisted value', () => {
        const out = normalizeProviderSettings({ ddg: { safeSearch: 'off' } }, { safeSearch: 'strict' });
        expect(out.ddg.safeSearch).toBe('off');
        expect(out.searxng.safeSearch).toBe('strict');
        expect(out.brave.safeSearch).toBe('strict');
    });

    test('an invalid legacy value falls back to the field default', () => {
        expect(normalizeProviderConfig('ddg', undefined, 'bogus').safeSearch).toBe('moderate');
    });
});
