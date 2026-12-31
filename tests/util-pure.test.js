import path from 'node:path';
import { describe, test, expect, jest } from '@jest/globals';
import {
    isValidHostLabel,
    keyToEnv,
    keyToLukerEnv,
    getConfigEnvKeys,
    getConfigValue,
    getBasicAuthHeader,
    getHexString,
    normalizeZipEntryPath,
    deepMerge,
    uuidv4,
    humanizedDateTime,
    tryParse,
    clientRelativePath,
    clientRelativeUrl,
    getUniqueName,
    removeFileExtension,
    removeColorFormatting,
    getSeparator,
    isValidUrl,
    urlHostnameToIPv6,
    toBoolean,
    stringToBool,
    trimV1,
    trimTrailingSlash,
    mutateJsonString,
    isGitMetadataSegment,
    hasGitMetadataSegment,
    isPathUnderParent,
    isFileURL,
    getRequestURL,
    delay,
    formatBytes,
    sanitizeSafeCharacterReplacements,
    generateTimestamp,
    mergeObjectWithYaml,
    excludeKeysByYaml,
    modelIdMatchesFamily,
    getArrayBufferSlice,
    Cache,
    MemoryLimitedMap,
    getLanAddressCandidates,
    isManagedLanAddress,
    isLoopbackBaseUrl,
    isMainServerLoopbackOnly,
    isPublicOrDomainBaseUrl,
    getUnavailablePinnedIPv4,
    buildLanUrlCandidateDetails,
    buildLanBaseUrlCandidates,
    createDrainingThrottle,
} from '../src/util';

describe('isGitMetadataSegment & hasGitMetadataSegment', () => {
    test.each([
        '.git',
        '.GIT',
        '.Git',
        '.git.',
        '.git ',
        '.git. . ',
    ])('identifies %p as a git metadata segment', (segment) => {
        expect(isGitMetadataSegment(segment)).toBe(true);
        expect(hasGitMetadataSegment(segment)).toBe(true);
        expect(hasGitMetadataSegment(`extensions/demo/${segment}/config`)).toBe(true);
        expect(hasGitMetadataSegment(`extensions\\demo\\${segment}\\HEAD`)).toBe(true);
    });

    test.each([
        '.gitignore',
        '.github',
        'my.git',
        'repo.git',
        'git',
        'index.js',
        '',
    ])('allows non-.git segment %p', (segment) => {
        expect(isGitMetadataSegment(segment)).toBe(false);
        expect(hasGitMetadataSegment(`extensions/demo/${segment}`)).toBe(false);
    });
});

describe('keyToEnv', () => {
    test('should convert dotted key to env var format', () => {
        expect(keyToEnv('extensions.models.speechToText')).toBe('SILLYTAVERN_EXTENSIONS_MODELS_SPEECHTOTEXT');
    });

    test('should handle simple key without dots', () => {
        expect(keyToEnv('port')).toBe('SILLYTAVERN_PORT');
    });

    test('should coerce non-string input via String()', () => {
        expect(keyToEnv(42)).toBe('SILLYTAVERN_42');
    });
});

describe('keyToLukerEnv', () => {
    test('should convert dotted key to LUKER_ env var format', () => {
        expect(keyToLukerEnv('extensions.models.speechToText')).toBe('LUKER_EXTENSIONS_MODELS_SPEECHTOTEXT');
    });

    test('should handle simple key without dots', () => {
        expect(keyToLukerEnv('disableUpdateCheck')).toBe('LUKER_DISABLEUPDATECHECK');
    });
});

describe('getConfigEnvKeys', () => {
    test('should list compact and snake_case spellings for both prefixes', () => {
        expect(getConfigEnvKeys('disableUpdateCheck')).toEqual([
            'LUKER_DISABLEUPDATECHECK',
            'LUKER_DISABLE_UPDATE_CHECK',
            'SILLYTAVERN_DISABLEUPDATECHECK',
            'SILLYTAVERN_DISABLE_UPDATE_CHECK',
        ]);
    });

    test('should not duplicate names for all-lowercase dotted keys', () => {
        expect(getConfigEnvKeys('hostWhitelist.enabled')).toEqual([
            'LUKER_HOSTWHITELIST_ENABLED',
            'LUKER_HOST_WHITELIST_ENABLED',
            'SILLYTAVERN_HOSTWHITELIST_ENABLED',
            'SILLYTAVERN_HOST_WHITELIST_ENABLED',
        ]);
    });
});

describe('getConfigValue', () => {
    test('should parse env var "false" as boolean false with boolean converter', () => {
        const envKey = keyToEnv('hostWhitelist.enabled');
        const originalValue = process.env[envKey];
        process.env[envKey] = 'false';

        expect(getConfigValue('hostWhitelist.enabled', true, 'boolean')).toBe(false);

        if (originalValue === undefined) {
            delete process.env[envKey];
        } else {
            process.env[envKey] = originalValue;
        }
    });

    test('should prefer the LUKER_ prefixed env var over the SILLYTAVERN_ one', () => {
        const sillyTavernEnvKey = keyToEnv('hostWhitelist.enabled');
        const lukerEnvKey = keyToLukerEnv('hostWhitelist.enabled');
        const originalSillyTavernValue = process.env[sillyTavernEnvKey];
        const originalLukerValue = process.env[lukerEnvKey];
        process.env[sillyTavernEnvKey] = 'true';
        process.env[lukerEnvKey] = 'false';

        expect(getConfigValue('hostWhitelist.enabled', true, 'boolean')).toBe(false);

        if (originalSillyTavernValue === undefined) {
            delete process.env[sillyTavernEnvKey];
        } else {
            process.env[sillyTavernEnvKey] = originalSillyTavernValue;
        }
        if (originalLukerValue === undefined) {
            delete process.env[lukerEnvKey];
        } else {
            process.env[lukerEnvKey] = originalLukerValue;
        }
    });

    test('should accept the snake_case spelling of a camelCase key', () => {
        const envKey = 'LUKER_DISABLE_UPDATE_CHECK';
        const originalValue = process.env[envKey];
        process.env[envKey] = 'true';

        expect(getConfigValue('disableUpdateCheck', false, 'boolean')).toBe(true);

        if (originalValue === undefined) {
            delete process.env[envKey];
        } else {
            process.env[envKey] = originalValue;
        }
    });
});

describe('getBasicAuthHeader', () => {
    test('should return a valid Basic auth header', () => {
        expect(getBasicAuthHeader('user:pass')).toBe('Basic dXNlcjpwYXNz');
    });

    test('should handle empty string', () => {
        expect(getBasicAuthHeader('')).toBe('Basic ');
    });
});

describe('getHexString', () => {
    test('should return a string of the requested length', () => {
        expect(getHexString(8)).toHaveLength(8);
        expect(getHexString(32)).toHaveLength(32);
    });

    test('should only contain hex characters', () => {
        expect(getHexString(64)).toMatch(/^[0-9a-f]+$/);
    });

    test('should return empty string for length 0', () => {
        expect(getHexString(0)).toBe('');
    });
});

describe('normalizeZipEntryPath', () => {
    test('should normalize backslashes to forward slashes', () => {
        expect(normalizeZipEntryPath('foo\\bar\\baz.txt')).toBe('foo/bar/baz.txt');
    });

    test('should strip leading ./', () => {
        expect(normalizeZipEntryPath('./file.txt')).toBe('file.txt');
    });

    test('should strip leading /', () => {
        expect(normalizeZipEntryPath('/absolute/path.txt')).toBe('absolute/path.txt');
    });

    test('should preserve file and directory names starting with two dots', () => {
        expect(normalizeZipEntryPath('..icon.png')).toBe('..icon.png');
        expect(normalizeZipEntryPath('..assets/icon.png')).toBe('..assets/icon.png');
    });

    test('should reject path traversal', () => {
        expect(normalizeZipEntryPath('..')).toBeNull();
        expect(normalizeZipEntryPath('../etc/passwd')).toBeNull();
    });

    test('should reject non-string input', () => {
        expect(normalizeZipEntryPath(42)).toBeNull();
        expect(normalizeZipEntryPath(null)).toBeNull();
    });

    test('should reject empty or whitespace-only string', () => {
        expect(normalizeZipEntryPath('')).toBeNull();
        expect(normalizeZipEntryPath('   ')).toBeNull();
    });
});

describe('deepMerge', () => {
    test('should merge flat objects', () => {
        expect(deepMerge({ a: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 });
    });

    test('should recursively merge nested objects', () => {
        const target = { nested: { a: 1, b: 2 } };
        const source = { nested: { b: 3, c: 4 } };
        expect(deepMerge(target, source)).toEqual({ nested: { a: 1, b: 3, c: 4 } });
    });

    test('should override primitives with source values', () => {
        expect(deepMerge({ a: 1 }, { a: 2 })).toEqual({ a: 2 });
    });

    test('should not mutate original objects', () => {
        const target = { a: { x: 1 } };
        const source = { a: { y: 2 } };
        const result = deepMerge(target, source);
        expect(target).toEqual({ a: { x: 1 } });
        expect(result).toEqual({ a: { x: 1, y: 2 } });
    });

    test('should handle empty source', () => {
        expect(deepMerge({ a: 1 }, {})).toEqual({ a: 1 });
    });
});

describe('uuidv4', () => {
    test('should return a valid UUIDv4 format', () => {
        const uuid = uuidv4();
        expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    test('should return unique values', () => {
        const a = uuidv4();
        const b = uuidv4();
        expect(a).not.toBe(b);
    });
});

describe('humanizedDateTime', () => {
    test('should format a known timestamp correctly', () => {
        // 2024-01-15 09:05:03.007 UTC
        const timestamp = Date.UTC(2024, 0, 15, 9, 5, 3, 7);
        const result = humanizedDateTime(timestamp);
        // The output uses local time, so just check the format pattern
        expect(result).toMatch(/^\d{4}-\d{2}-\d{2}@\d{2}h\d{2}m\d{2}s\d{3}ms$/);
    });
});

describe('tryParse', () => {
    test('should parse valid JSON', () => {
        expect(tryParse('{"a":1}')).toEqual({ a: 1 });
    });

    test('should parse JSON array', () => {
        expect(tryParse('[1,2,3]')).toEqual([1, 2, 3]);
    });

    test('should return undefined for invalid JSON', () => {
        expect(tryParse('not json')).toBeUndefined();
    });

    test('should return undefined for empty string', () => {
        expect(tryParse('')).toBeUndefined();
    });
});

describe('clientRelativePath', () => {
    test('should strip the root prefix and use forward slashes', () => {
        expect(clientRelativePath('/data/user', '/data/user/images/pic.png')).toBe('/images/pic.png');
    });

    test('should normalize relative root against resolved absolute inputPath', () => {
        const relativeRoot = path.join('data', 'default-user');
        const resolvedInput = path.resolve(relativeRoot, 'user', 'images', 'pic.png');
        expect(clientRelativePath(relativeRoot, resolvedInput)).toBe('/user/images/pic.png');
    });

    test('should normalize absolute root against relative inputPath', () => {
        const relativeRoot = path.join('data', 'default-user');
        const resolvedRoot = path.resolve(relativeRoot);
        const relativeInput = path.join(relativeRoot, 'user', 'images', 'pic.png');
        expect(clientRelativePath(resolvedRoot, relativeInput)).toBe('/user/images/pic.png');
    });

    test('should handle trailing separator on root and equal root path', () => {
        expect(clientRelativePath('/data/user/', '/data/user/images/pic.png')).toBe('/images/pic.png');
        expect(clientRelativePath('/data/user', '/data/user')).toBe('');
    });

    test('should throw if path is outside root or only shares a directory name prefix', () => {
        expect(() => clientRelativePath('/data/user', '/other/path')).toThrow('Input path does not start with the root directory');
        expect(() => clientRelativePath('/data/user', '/data/user2/images/pic.png')).toThrow('Input path does not start with the root directory');
        expect(() => clientRelativePath('/data/user', '/data/user/../other/pic.png')).toThrow('Input path does not start with the root directory');
    });
});

describe('clientRelativeUrl', () => {
    test('should encode # and ?', () => {
        expect(clientRelativeUrl('/data/user', '/data/user/images/Chatbot #T4LK1-e/pic?1.png')).toBe('/images/Chatbot %23T4LK1-e/pic%3F1.png');
    });

    test('should keep other characters unchanged', () => {
        expect(clientRelativeUrl('/data/user', '/data/user/images/Café chat/pic 1.png')).toBe('/images/Café chat/pic 1.png');
    });
});

describe('getUniqueName', () => {
    test('should return base name with index when first try collides', () => {
        const existing = new Set(['Alice']);
        const result = getUniqueName('Alice', name => existing.has(name));
        expect(result).toBe('Alice (1)');
    });

    test('should increment index until unique', () => {
        const existing = new Set(['Bob', 'Bob (1)', 'Bob (2)']);
        const result = getUniqueName('Bob', name => existing.has(name));
        expect(result).toBe('Bob (3)');
    });

    test('should return null when maxTries exceeded', () => {
        const result = getUniqueName('X', () => true, { maxTries: 3 });
        expect(result).toBeNull();
    });

    test('should support custom nameBuilder', () => {
        const existing = new Set(['doc.txt']);
        const result = getUniqueName('doc.txt', name => existing.has(name), {
            nameBuilder: (base, i) => `doc (${i}).txt`,
        });
        expect(result).toBe('doc (1).txt');
    });

    test('should check basename first when startIndex is 0', () => {
        const result = getUniqueName('Free', () => false, { startIndex: 0 });
        expect(result).toBe('Free');
    });
});

describe('removeFileExtension', () => {
    test('should remove a single extension', () => {
        expect(removeFileExtension('image.png')).toBe('image');
    });

    test('should remove only the last extension', () => {
        expect(removeFileExtension('archive.tar.gz')).toBe('archive.tar');
    });

    test('should return filename unchanged if no extension', () => {
        expect(removeFileExtension('README')).toBe('README');
    });

    test('should handle dotfiles', () => {
        expect(removeFileExtension('.gitignore')).toBe('');
    });
});

describe('removeColorFormatting', () => {
    test('should strip ANSI color codes', () => {
        expect(removeColorFormatting('\x1b[31mError\x1b[0m')).toBe('Error');
    });

    test('should return plain text unchanged', () => {
        expect(removeColorFormatting('no colors here')).toBe('no colors here');
    });
});

describe('getSeparator', () => {
    test('should return n equals signs', () => {
        expect(getSeparator(5)).toBe('=====');
    });

    test('should return empty string for 0', () => {
        expect(getSeparator(0)).toBe('');
    });
});

describe('isValidUrl', () => {
    test('should accept valid HTTP URLs', () => {
        expect(isValidUrl('https://example.com')).toBe(true);
        expect(isValidUrl('http://localhost:8080/path')).toBe(true);
    });

    test('should accept file URLs', () => {
        expect(isValidUrl('file:///tmp/test.txt')).toBe(true);
    });

    test('should reject non-URL strings', () => {
        expect(isValidUrl('not a url')).toBe(false);
        expect(isValidUrl('')).toBe(false);
    });
});

describe('urlHostnameToIPv6', () => {
    test('should strip surrounding brackets', () => {
        expect(urlHostnameToIPv6('[::1]')).toBe('::1');
    });

    test('should handle already-clean hostname', () => {
        expect(urlHostnameToIPv6('::1')).toBe('::1');
    });

    test('should handle IPv4 passthrough', () => {
        expect(urlHostnameToIPv6('127.0.0.1')).toBe('127.0.0.1');
    });
});

describe('toBoolean', () => {
    test('should handle "true" and "false" strings case-insensitively', () => {
        expect(toBoolean('true')).toBe(true);
        expect(toBoolean('TRUE')).toBe(true);
        expect(toBoolean('false')).toBe(false);
        expect(toBoolean('False')).toBe(false);
    });

    test('should handle whitespace around boolean strings', () => {
        expect(toBoolean('  true  ')).toBe(true);
    });

    test('should use JS truthiness for non-boolean strings', () => {
        expect(toBoolean('hello')).toBe(true);
        expect(toBoolean('')).toBe(false);
    });

    test('should handle non-string values', () => {
        expect(toBoolean(1)).toBe(true);
        expect(toBoolean(0)).toBe(false);
        expect(toBoolean(null)).toBe(false);
        expect(toBoolean(undefined)).toBe(false);
    });
});

describe('stringToBool', () => {
    test('should convert "true" to true', () => {
        expect(stringToBool('true')).toBe(true);
        expect(stringToBool(' TRUE ')).toBe(true);
    });

    test('should convert "false" to false', () => {
        expect(stringToBool('false')).toBe(false);
    });

    test('should pass through non-boolean strings', () => {
        expect(stringToBool('hello')).toBe('hello');
    });

    test('should pass through null', () => {
        expect(stringToBool(null)).toBe(null);
    });
});

describe('trimV1', () => {
    test('should remove trailing /v1', () => {
        expect(trimV1('https://api.example.com/v1')).toBe('https://api.example.com');
    });

    test('should remove trailing slash', () => {
        expect(trimV1('https://api.example.com/')).toBe('https://api.example.com');
    });

    test('should remove trailing slash then /v1', () => {
        expect(trimV1('https://api.example.com/v1/')).toBe('https://api.example.com');
    });

    test('should handle null/undefined gracefully', () => {
        expect(trimV1(null)).toBe('');
        expect(trimV1(undefined)).toBe('');
    });
});

describe('trimTrailingSlash', () => {
    test('should remove trailing slash', () => {
        expect(trimTrailingSlash('https://example.com/')).toBe('https://example.com');
    });

    test('should leave non-trailing-slash URLs unchanged', () => {
        expect(trimTrailingSlash('https://example.com')).toBe('https://example.com');
    });

    test('should handle null/undefined gracefully', () => {
        expect(trimTrailingSlash(null)).toBe('');
    });
});

describe('mutateJsonString', () => {
    test('should apply mutation and re-serialize', () => {
        const result = mutateJsonString('{"a":1}', obj => { obj.b = 2; });
        expect(JSON.parse(result)).toEqual({ a: 1, b: 2 });
    });

    test('should return original string on invalid JSON', () => {
        const input = 'not json';
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        expect(mutateJsonString(input, () => {})).toBe(input);
        spy.mockRestore();
    });
});

describe('isPathUnderParent', () => {
    test('should accept child paths', () => {
        expect(isPathUnderParent('/data', '/data/users/file.txt')).toBe(true);
    });

    test('should reject traversal attempts', () => {
        expect(isPathUnderParent('/data', '/data/../etc/passwd')).toBe(false);
    });

    test('should reject sibling paths', () => {
        expect(isPathUnderParent('/data/a', '/data/b')).toBe(false);
    });

    test('should accept the parent path itself', () => {
        expect(isPathUnderParent('/data', '/data')).toBe(true);
    });
});

describe('isFileURL', () => {
    test('should detect file:// string URLs', () => {
        expect(isFileURL('file:///tmp/test.txt')).toBe(true);
    });

    test('should reject non-file string URLs', () => {
        expect(isFileURL('https://example.com')).toBe(false);
    });

    test('should detect file:// URL objects', () => {
        expect(isFileURL(new URL('file:///tmp/test.txt'))).toBe(true);
    });

    test('should detect file:// Request objects', () => {
        expect(isFileURL(new Request('file:///tmp/test.txt'))).toBe(true);
    });

    test('should return false for non-matching types', () => {
        expect(isFileURL(42)).toBe(false);
    });
});

describe('getRequestURL', () => {
    test('should return string URLs as-is', () => {
        expect(getRequestURL('https://example.com')).toBe('https://example.com');
    });

    test('should extract href from URL objects', () => {
        expect(getRequestURL(new URL('https://example.com/path'))).toBe('https://example.com/path');
    });

    test('should extract url from Request objects', () => {
        expect(getRequestURL(new Request('https://example.com/path'))).toBe('https://example.com/path');
    });

    test('should throw for invalid types', () => {
        expect(() => getRequestURL(42)).toThrow(TypeError);
    });
});

describe('delay', () => {
    test('should resolve after the specified time', async () => {
        jest.useFakeTimers();
        let resolved = false;
        delay(50).then(() => { resolved = true; });
        expect(resolved).toBe(false);
        jest.advanceTimersByTime(50);
        await Promise.resolve();
        expect(resolved).toBe(true);
        jest.useRealTimers();
    });

    test('should return a promise', () => {
        jest.useFakeTimers();
        const result = delay(0);
        expect(result).toBeInstanceOf(Promise);
        jest.useRealTimers();
    });
});

describe('formatBytes', () => {
    test('should format bytes to human-readable string', () => {
        expect(formatBytes(0)).toBe('0B');
        expect(formatBytes(1024)).toBe('1KB');
        expect(formatBytes(1048576)).toBe('1MB');
    });

    test('should return empty string for null/undefined', () => {
        expect(formatBytes(null)).toBe('');
        expect(formatBytes(undefined)).toBe('');
    });
});

describe('sanitizeSafeCharacterReplacements', () => {
    test('should always return underscore', () => {
        expect(sanitizeSafeCharacterReplacements('/')).toBe('_');
        expect(sanitizeSafeCharacterReplacements('\\')).toBe('_');
        expect(sanitizeSafeCharacterReplacements(':')).toBe('_');
        expect(sanitizeSafeCharacterReplacements('')).toBe('_');
    });
});

describe('generateTimestamp', () => {
    test('should return YYYYMMDD-HHMMSS format for a known date', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2025-07-15T09:30:45'));
        expect(generateTimestamp()).toBe('20250715-093045');
        jest.useRealTimers();
    });
});

describe('mergeObjectWithYaml', () => {
    test('should merge a YAML object into the target', () => {
        const obj = { a: 1 };
        mergeObjectWithYaml(obj, 'b: 2\nc: 3');
        expect(obj).toEqual({ a: 1, b: 2, c: 3 });
    });

    test('should merge a YAML array of objects into the target', () => {
        const obj = { a: 1 };
        mergeObjectWithYaml(obj, '- b: 2\n- c: 3');
        expect(obj).toEqual({ a: 1, b: 2, c: 3 });
    });

    test('should override existing keys', () => {
        const obj = { a: 1 };
        mergeObjectWithYaml(obj, 'a: 99');
        expect(obj.a).toBe(99);
    });

    test('should do nothing for empty/falsy yamlString', () => {
        const obj = { a: 1 };
        mergeObjectWithYaml(obj, '');
        mergeObjectWithYaml(obj, null);
        mergeObjectWithYaml(obj, undefined);
        expect(obj).toEqual({ a: 1 });
    });

    test('should not throw on invalid YAML', () => {
        const obj = { a: 1 };
        expect(() => mergeObjectWithYaml(obj, '{{{')).not.toThrow();
        expect(obj).toEqual({ a: 1 });
    });

    test('should skip non-object items in YAML array', () => {
        const obj = { a: 1 };
        mergeObjectWithYaml(obj, '- hello\n- b: 2');
        expect(obj).toEqual({ a: 1, b: 2 });
    });
});

describe('getArrayBufferSlice', () => {
    test('returns an exact ArrayBuffer for Buffer views', () => {
        const source = Buffer.alloc(16, 0);
        source.write('abc', 4, 'utf8');
        const view = source.subarray(4, 7);

        expect(view.byteLength).toBe(3);
        expect(view.buffer.byteLength).toBe(16);

        const exact = getArrayBufferSlice(view);
        expect(exact.byteLength).toBe(3);
        expect(Buffer.from(exact).toString('utf8')).toBe('abc');
    });

    test('throws for non-Uint8Array input', () => {
        expect(() => getArrayBufferSlice('abc')).toThrow(TypeError);
    });
});

describe('excludeKeysByYaml', () => {
    test('should delete keys listed in a YAML array', () => {
        const obj = { a: 1, b: 2, c: 3 };
        excludeKeysByYaml(obj, '- a\n- c');
        expect(obj).toEqual({ b: 2 });
    });

    test('should delete keys from a YAML object', () => {
        const obj = { a: 1, b: 2 };
        excludeKeysByYaml(obj, 'a: whatever\nb: whatever');
        expect(obj).toEqual({});
    });

    test('should delete a single string key', () => {
        const obj = { a: 1, b: 2 };
        excludeKeysByYaml(obj, 'a');
        expect(obj).toEqual({ b: 2 });
    });

    test('should do nothing for empty/falsy yamlString', () => {
        const obj = { a: 1 };
        excludeKeysByYaml(obj, '');
        excludeKeysByYaml(obj, null);
        expect(obj).toEqual({ a: 1 });
    });

    test('should not throw on invalid YAML', () => {
        const obj = { a: 1 };
        expect(() => excludeKeysByYaml(obj, '{{{')).not.toThrow();
        expect(obj).toEqual({ a: 1 });
    });
});

describe('Cache', () => {
    test('should store and retrieve values', () => {
        const cache = new Cache(1000);
        cache.set('key', 'value');
        expect(cache.get('key')).toBe('value');
    });

    test('should return null for missing keys', () => {
        const cache = new Cache(1000);
        expect(cache.get('missing')).toBeNull();
    });

    test('should return null for expired entries', () => {
        jest.useFakeTimers();
        const cache = new Cache(10);
        cache.set('key', 'value');
        jest.advanceTimersByTime(20);
        expect(cache.get('key')).toBeNull();
        jest.useRealTimers();
    });

    test('should remove entries', () => {
        const cache = new Cache(1000);
        cache.set('key', 'value');
        cache.remove('key');
        expect(cache.get('key')).toBeNull();
    });

    test('should clear all entries', () => {
        const cache = new Cache(1000);
        cache.set('a', 1);
        cache.set('b', 2);
        cache.clear();
        expect(cache.get('a')).toBeNull();
        expect(cache.get('b')).toBeNull();
    });

    test('prunes expired entries on write, evicts oldest entries when maxEntries is reached, and validates maxEntries', () => {
        expect(() => new Cache(1000, { maxEntries: 0 })).toThrow(RangeError);
        expect(() => new Cache(1000, { maxEntries: -5 })).toThrow(RangeError);
        expect(() => new Cache(1000, { maxEntries: 1.5 })).toThrow(RangeError);
        expect(() => new Cache(1000, { maxEntries: Number.NaN })).toThrow(RangeError);

        jest.useFakeTimers();
        try {
            const bounded = new Cache(50, { maxEntries: 2 });
            bounded.set('a', 1);
            bounded.set('b', 2);
            expect(bounded.size).toBe(2);

            // Exceeding maxEntries evicts oldest inserted key
            bounded.set('c', 3);
            expect(bounded.size).toBe(2);
            expect(bounded.get('a')).toBeNull();
            expect(bounded.get('b')).toBe(2);
            expect(bounded.get('c')).toBe(3);

            // Updating an existing key refreshes its recency
            bounded.set('b', 20);
            bounded.set('d', 4);
            expect(bounded.size).toBe(2);
            expect(bounded.get('c')).toBeNull();
            expect(bounded.get('b')).toBe(20);
            expect(bounded.get('d')).toBe(4);

            // Advancing past TTL prunes expired entries before inserting
            jest.advanceTimersByTime(60);
            bounded.set('e', 5);
            expect(bounded.size).toBe(1);
            expect(bounded.get('b')).toBeNull();
            expect(bounded.get('d')).toBeNull();
            expect(bounded.get('e')).toBe(5);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('MemoryLimitedMap', () => {
    test('should store and retrieve values', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('key', 'value');
        expect(map.get('key')).toBe('value');
        expect(map.has('key')).toBe(true);
    });

    test('should reject non-string keys and values', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set(123, 'value');
        map.set('key', 123);
        expect(map.size()).toBe(0);
    });

    test('should evict oldest entries when memory limit is reached', () => {
        // 20 bytes capacity = 10 chars (2 bytes per char)
        const map = new MemoryLimitedMap('20B');
        map.set('a', '12345'); // 10 bytes
        map.set('b', '12345'); // 10 bytes, fills capacity
        map.set('c', '12345'); // 10 bytes, should evict 'a'
        expect(map.has('a')).toBe(false);
        expect(map.has('b')).toBe(true);
        expect(map.has('c')).toBe(true);
    });

    test('should reject values larger than max memory', () => {
        const map = new MemoryLimitedMap('10B');
        map.set('key', '123456'); // 12 bytes > 10 byte limit
        expect(map.has('key')).toBe(false);
    });

    test('should do nothing when maxMemory is 0', () => {
        const map = new MemoryLimitedMap('0B');
        map.set('key', 'value');
        expect(map.size()).toBe(0);
    });

    test('should track memory usage', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('key', 'hello'); // 10 bytes
        expect(map.totalMemory()).toBe(10);
    });

    test('should update memory when overwriting a key', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('key', 'hi');    // 4 bytes
        map.set('key', 'hello'); // 10 bytes
        expect(map.totalMemory()).toBe(10);
        expect(map.get('key')).toBe('hello');
    });

    test('should delete entries and free memory', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('key', 'hello');
        expect(map.delete('key')).toBe(true);
        expect(map.totalMemory()).toBe(0);
        expect(map.has('key')).toBe(false);
    });

    test('should return false when deleting non-existent key', () => {
        const map = new MemoryLimitedMap('1 MB');
        expect(map.delete('nope')).toBe(false);
    });

    test('should clear all entries and reset memory', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('a', 'hello');
        map.set('b', 'world');
        map.clear();
        expect(map.size()).toBe(0);
        expect(map.totalMemory()).toBe(0);
    });

    test('should iterate with forEach', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('a', '1');
        map.set('b', '2');
        const entries = [];
        map.forEach((value, key) => entries.push([key, value]));
        expect(entries).toEqual([['a', '1'], ['b', '2']]);
    });

    test('should expose keys and values iterators', () => {
        const map = new MemoryLimitedMap('1 MB');
        map.set('a', '1');
        map.set('b', '2');
        expect([...map.keys()]).toEqual(['a', 'b']);
        expect([...map.values()]).toEqual(['1', '2']);
    });

    test('estimateStringSize should return 2 bytes per character', () => {
        expect(MemoryLimitedMap.estimateStringSize('hello')).toBe(10);
        expect(MemoryLimitedMap.estimateStringSize('')).toBe(0);
        expect(MemoryLimitedMap.estimateStringSize(null)).toBe(0);
    });
});

describe('modelIdMatchesFamily', () => {
    test('matches bare model ids', () => {
        expect(modelIdMatchesFamily('kimi-k3', /^kimi-k3/)).toBe(true);
        expect(modelIdMatchesFamily('claude-sonnet-4-5', /^claude-sonnet-4/)).toBe(true);
    });

    test('strips vendor namespace prefixes (last path segment wins)', () => {
        expect(modelIdMatchesFamily('moonshotai/kimi-k3', /^kimi-k3/)).toBe(true);
        expect(modelIdMatchesFamily('moonshot/kimi-k2.6-0915', /^kimi-k2\.6/)).toBe(true);
        expect(modelIdMatchesFamily('anthropic/claude-sonnet-4-5', /^claude-sonnet-4/)).toBe(true);
    });

    test('does not match when the tail segment differs', () => {
        expect(modelIdMatchesFamily('kimi-latest', /^kimi-k3/)).toBe(false);
        expect(modelIdMatchesFamily('moonshotai/kimi-latest', /^kimi-k3/)).toBe(false);
    });

    test('coerces non-string input via String()', () => {
        expect(modelIdMatchesFamily(null, /^kimi-k3/)).toBe(false);
        expect(modelIdMatchesFamily(undefined, /^kimi-k3/)).toBe(false);
    });
});

describe('getLanAddressCandidates', () => {
    test('drops loopback, internal, and link-local addresses', () => {
        const interfaces = {
            lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
            eth0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }],
            en0: [{ address: '169.254.10.5', family: 'IPv4', internal: false }],
        };
        expect(getLanAddressCandidates(interfaces)).toEqual([{ address: '192.168.1.20', iface: 'eth0', tier: 'lan' }]);
    });

    test('ranks physical LAN/hotspot interfaces ahead of generic private, public, and cellular/virtual interfaces', () => {
        const interfaces = {
            rmnet_data0: [{ address: '10.5.6.7', family: 4, internal: false, cidr: '10.5.6.7/30' }],
            ccmni0: [{ address: '10.9.8.7', family: 4, internal: false }],
            docker0: [{ address: '172.17.0.1', family: 4, internal: false }],
            'Clash Meta': [{ address: '198.18.0.1', family: 4, internal: false }],
            utun4: [{ address: '100.64.0.12', family: 4, internal: false }],
            'vEthernet (WSL)': [{ address: '172.24.0.1', family: 4, internal: false }],
            rndis0: [{ address: '192.168.42.129', family: 4, internal: false }],
            pub0: [{ address: '203.0.113.9', family: 4, internal: false }],
            eth0: [{ address: '10.0.0.5', family: 4, internal: false }],
            wlan0: [{ address: '192.168.43.1', family: 4, internal: false, cidr: '192.168.43.1/24' }],
        };
        const ranked = getLanAddressCandidates(interfaces);
        expect(ranked.map(c => [c.address, c.tier])).toEqual([
            ['192.168.43.1', 'lan'],
            ['10.0.0.5', 'lan'],
            ['192.168.42.129', 'private'],
            ['203.0.113.9', 'other'],
            ['198.18.0.1', 'deprioritized'],
            ['10.9.8.7', 'deprioritized'],
            ['172.17.0.1', 'deprioritized'],
            ['10.5.6.7', 'deprioritized'],
            ['100.64.0.12', 'deprioritized'],
            ['172.24.0.1', 'deprioritized'],
        ]);
        expect(ranked[0].cidr).toBe('192.168.43.1/24');
        expect(ranked[1].cidr).toBeUndefined();
    });

    test('preserves cidr from info.cidr or derives it from info.netmask when available', () => {
        const interfaces = {
            wlan0: [{ address: '192.168.43.1', family: 'IPv4', internal: false, cidr: '192.168.43.1/24' }],
            eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false, netmask: '255.255.0.0' }],
            en1: [{ address: '172.16.0.2', family: 'IPv4', internal: false, netmask: '255.0.255.0' }],
        };
        expect(getLanAddressCandidates(interfaces)).toEqual([
            { address: '172.16.0.2', iface: 'en1', tier: 'lan' },
            { address: '192.168.43.1', iface: 'wlan0', tier: 'lan', cidr: '192.168.43.1/24' },
            { address: '10.0.0.5', iface: 'eth0', tier: 'lan', cidr: '10.0.0.5/16' },
        ]);
    });

    test('deprioritizes point-to-point /30-/32 tunnel prefixes and generic tunnel adapter names beneath broadcast LANs', () => {
        const interfaces = {
            'Ethernet 2': [{ address: '172.19.0.1', family: 'IPv4', internal: false, netmask: '255.255.255.252' }],
            '以太网 2': [{ address: '172.20.0.1', family: 'IPv4', internal: false, cidr: '172.20.0.1/31' }],
            '本地连接 2': [{ address: '172.21.0.1', family: 'IPv4', internal: false, netmask: '255.255.255.255' }],
            'VPN Tunnel': [{ address: '172.22.0.1', family: 'IPv4', internal: false, cidr: '172.22.0.1/24' }],
            'Wi-Fi': [{ address: '192.168.1.25', family: 'IPv4', internal: false, netmask: '255.255.255.0' }],
            ap0: [{ address: '192.168.43.1', family: 'IPv4', internal: false, cidr: '192.168.43.1/28' }],
        };
        const ranked = getLanAddressCandidates(interfaces);
        expect(ranked.map(c => [c.iface, c.address, c.tier])).toEqual([
            ['Wi-Fi', '192.168.1.25', 'lan'],
            ['ap0', '192.168.43.1', 'lan'],
            ['Ethernet 2', '172.19.0.1', 'deprioritized'],
            ['VPN Tunnel', '172.22.0.1', 'deprioritized'],
            ['以太网 2', '172.20.0.1', 'deprioritized'],
            ['本地连接 2', '172.21.0.1', 'deprioritized'],
        ]);

        const details = buildLanUrlCandidateDetails('http://127.0.0.1:8000', { listen: false }, interfaces, { managed: true });
        expect(details.filter(d => d.autoSelect).map(d => d.address)).toEqual([
            '192.168.1.25',
            '192.168.43.1',
        ]);
        expect(isManagedLanAddress('172.19.0.1', interfaces)).toBe(true);
    });

    test('ignores IPv6 and empty interface slots', () => {
        const interfaces = {
            lo0: [{ address: '::1', family: 'IPv6', internal: true }],
            wlan0: [{ address: 'fe80::1', family: 'IPv6', internal: false }],
            down0: undefined,
        };
        expect(getLanAddressCandidates(interfaces)).toEqual([]);
    });
});

describe('buildLanBaseUrlCandidates', () => {
    const interfaces = {
        wlan0: [{ address: '192.168.43.1', family: 'IPv4', internal: false }],
        eth0: [{ address: '10.0.0.5', family: 'IPv4', internal: false }],
    };

    test('returns nothing when the server is loopback-only', () => {
        expect(buildLanBaseUrlCandidates('http://127.0.0.1:8000', { listen: false }, interfaces)).toEqual([]);
    });

    test('substitutes each interface address onto the request origin with non-10/8 before 10/8', () => {
        expect(buildLanBaseUrlCandidates('http://127.0.0.1:8000', { listen: true }, interfaces)).toEqual([
            'http://192.168.43.1:8000',
            'http://10.0.0.5:8000',
        ]);
    });

    test('uses the pinned listen address when it is available on an interface', () => {
        expect(buildLanBaseUrlCandidates(
            'http://127.0.0.1:8000',
            { listen: true, listenAddressIPv4: '192.168.43.1' },
            interfaces,
        )).toEqual(['http://192.168.43.1:8000']);
    });

    test('omits an unavailable pinned non-loopback IPv4 listen address', () => {
        expect(buildLanBaseUrlCandidates(
            'http://127.0.0.1:8000',
            { listen: true, listenAddressIPv4: '192.168.99.99' },
            interfaces,
        )).toEqual([]);
    });

    test('enumerates interfaces when the listen address is a wildcard', () => {
        expect(buildLanBaseUrlCandidates(
            'http://127.0.0.1:8000',
            { listen: true, listenAddressIPv4: '0.0.0.0' },
            interfaces,
        )).toHaveLength(2);
    });

    test('returns nothing for an unparsable primary URL', () => {
        expect(buildLanBaseUrlCandidates('not a url', { listen: true }, interfaces)).toEqual([]);
    });
});

describe('buildLanUrlCandidateDetails & isManagedLanAddress', () => {
    test('buildLanUrlCandidateDetails in managed mode excludes public, cellular WAN, and 198.18/15, and marks only Tier 0/1 autoSelect', () => {
        const interfaces = {
            wlan0: [{ address: '192.168.43.1', family: 'IPv4', internal: false }],
            pub0: [{ address: '203.0.113.9', family: 'IPv4', internal: false }],
            rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false }],
            'Clash': [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
            tailscale0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
            wg0: [{ address: '10.8.0.2', family: 'IPv4', internal: false }],
        };
        expect(buildLanUrlCandidateDetails('http://127.0.0.1:8000', { listen: false }, interfaces, { managed: true })).toEqual([
            { url: 'http://192.168.43.1:8000', address: '192.168.43.1', iface: 'wlan0', tier: 'lan', autoSelect: true },
            { url: 'http://100.64.1.2:8000', address: '100.64.1.2', iface: 'tailscale0', tier: 'deprioritized', autoSelect: false },
            { url: 'http://10.8.0.2:8000', address: '10.8.0.2', iface: 'wg0', tier: 'deprioritized', autoSelect: false },
        ]);
        expect(isManagedLanAddress('192.168.43.1', interfaces)).toBe(true);
        expect(isManagedLanAddress('100.64.1.2', interfaces)).toBe(true);
        expect(isManagedLanAddress('10.8.0.2', interfaces)).toBe(true);
        expect(isManagedLanAddress('203.0.113.9', interfaces)).toBe(false);
        expect(isManagedLanAddress('10.5.6.7', interfaces)).toBe(false);
        expect(isManagedLanAddress('198.18.0.1', interfaces)).toBe(false);
        expect(isManagedLanAddress('127.0.0.1', interfaces)).toBe(false);
    });

    test('host with only Tier 3 overlay and cellular interfaces has zero autoSelect managed candidates', () => {
        const interfaces = {
            rmnet0: [{ address: '10.5.6.7', family: 'IPv4', internal: false }],
            tailscale0: [{ address: '100.64.1.2', family: 'IPv4', internal: false }],
        };
        const details = buildLanUrlCandidateDetails('http://127.0.0.1:8000', { listen: false }, interfaces, { managed: true });
        expect(details).toEqual([
            { url: 'http://100.64.1.2:8000', address: '100.64.1.2', iface: 'tailscale0', tier: 'deprioritized', autoSelect: false },
        ]);
        expect(details.some(d => d.autoSelect)).toBe(false);
    });

    test('marks other tier autoSelect when listen is true and returns pinned entry with matching interface', () => {
        const interfaces = {
            wlan0: [{ address: '192.168.43.1', family: 'IPv4', internal: false }],
            pub0: [{ address: '203.0.113.9', family: 'IPv4', internal: false }],
            wg0: [{ address: '10.8.0.2', family: 'IPv4', internal: false }],
        };
        expect(buildLanUrlCandidateDetails('http://127.0.0.1:8000', { listen: true }, interfaces)).toEqual([
            { url: 'http://192.168.43.1:8000', address: '192.168.43.1', iface: 'wlan0', tier: 'lan', autoSelect: true },
            { url: 'http://203.0.113.9:8000', address: '203.0.113.9', iface: 'pub0', tier: 'other', autoSelect: true },
            { url: 'http://10.8.0.2:8000', address: '10.8.0.2', iface: 'wg0', tier: 'deprioritized', autoSelect: false },
        ]);
        expect(buildLanUrlCandidateDetails(
            'http://127.0.0.1:8000',
            { listen: true, listenAddressIPv4: '192.168.43.1' },
            interfaces,
        )).toEqual([
            { url: 'http://192.168.43.1:8000', address: '192.168.43.1', iface: 'wlan0', tier: 'lan', autoSelect: true },
        ]);
    });
});

describe('isMainServerLoopbackOnly', () => {
    test('returns true only when no active listener binds a non-loopback address', () => {
        expect(isMainServerLoopbackOnly({ listen: false })).toBe(true);
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: '127.0.0.1', enableIPv6: false })).toBe(true);
        expect(isMainServerLoopbackOnly({
            listen: true,
            listenAddressIPv4: '127.0.1.1',
            enableIPv6: true,
            listenAddressIPv6: '[::1]',
        })).toBe(true);
        expect(isMainServerLoopbackOnly({
            listen: true,
            listenAddressIPv4: '0.0.0.0',
            enableIPv4: false,
            enableIPv6: true,
            listenAddressIPv6: '[::1]',
        })).toBe(true);
    });

    test('returns false for wildcard, hostname, non-loopback IPv4, or non-loopback IPv6 listeners', () => {
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: '0.0.0.0' })).toBe(false);
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: 'localhost', enableIPv6: false })).toBe(false);
        expect(isMainServerLoopbackOnly({
            listen: true,
            listenAddressIPv4: '127.0.0.1',
            enableIPv6: 'auto',
            listenAddressIPv6: '[::]',
        })).toBe(false);
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: '192.168.1.10', enableIPv6: false })).toBe(false);
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: '127.0.0.1', enableIPv6: true })).toBe(false);
        expect(isMainServerLoopbackOnly({ listen: true, listenAddressIPv4: ' 127.0.0.1 ', enableIPv6: false })).toBe(false);
    });
});

describe('isPublicOrDomainBaseUrl', () => {
    test('returns true for domains and public IPs and false for loopback, private, and overlay URLs', () => {
        expect(isPublicOrDomainBaseUrl('https://luker.example.com')).toBe(true);
        expect(isPublicOrDomainBaseUrl('http://203.0.113.5:8000')).toBe(true);
        expect(isPublicOrDomainBaseUrl('http://127.0.0.1:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('http://localhost:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('http://[::1]:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('http://192.168.1.5:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('http://100.64.1.2:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('http://[fd00::1]:8000')).toBe(false);
        expect(isPublicOrDomainBaseUrl('')).toBe(false);
        expect(isPublicOrDomainBaseUrl(null)).toBe(false);
    });
});

describe('getUnavailablePinnedIPv4', () => {
    const interfaces = {
        wlan0: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
    };

    test('returns unavailable pinned non-loopback IPv4 and null otherwise', () => {
        expect(getUnavailablePinnedIPv4({ listen: true, listenAddressIPv4: '192.168.99.99' }, interfaces)).toBe('192.168.99.99');
        expect(getUnavailablePinnedIPv4({ listen: true, listenAddressIPv4: '192.168.1.10' }, interfaces)).toBeNull();
        expect(getUnavailablePinnedIPv4({ listen: true, listenAddressIPv4: '127.0.0.1' }, interfaces)).toBeNull();
        expect(getUnavailablePinnedIPv4({ listen: true, listenAddressIPv4: '0.0.0.0' }, interfaces)).toBeNull();
        expect(getUnavailablePinnedIPv4({ listen: false, listenAddressIPv4: '192.168.99.99' }, interfaces)).toBeNull();
        expect(getUnavailablePinnedIPv4({ listen: true, listenAddressIPv4: '192.168.99.99', enableIPv4: false }, interfaces)).toBeNull();
    });
});

describe('buildLanUrlCandidateDetails managed origin construction', () => {
    test('uses cliArgs.ssl and cliArgs.port instead of reverse-proxy primaryBaseUrl when managed and loopback-only', () => {
        const interfaces = {
            wlan0: [{ address: '192.168.1.25', family: 'IPv4', internal: false }],
        };
        expect(buildLanUrlCandidateDetails(
            'https://luker.example.com',
            { listen: false, ssl: false, port: 8000 },
            interfaces,
            { managed: true },
        )).toEqual([
            { url: 'http://192.168.1.25:8000', address: '192.168.1.25', iface: 'wlan0', tier: 'lan', autoSelect: true },
        ]);

        expect(buildLanUrlCandidateDetails(
            'https://luker.example.com',
            { listen: true, listenAddressIPv4: '127.0.0.1', enableIPv6: false, ssl: false, port: 8000 },
            interfaces,
            { managed: true },
        )).toEqual([
            { url: 'http://192.168.1.25:8000', address: '192.168.1.25', iface: 'wlan0', tier: 'lan', autoSelect: true },
        ]);

        expect(buildLanUrlCandidateDetails(
            'http://127.0.0.1:8000',
            { listen: false, ssl: true, port: 8443 },
            interfaces,
            { managed: true },
        )).toEqual([
            { url: 'https://192.168.1.25:8443', address: '192.168.1.25', iface: 'wlan0', tier: 'lan', autoSelect: true },
        ]);
    });
});

describe('isLoopbackBaseUrl', () => {
    test('identifies loopback origins and rejects LAN/empty URLs', () => {
        expect(isLoopbackBaseUrl('http://127.0.0.1:8000')).toBe(true);
        expect(isLoopbackBaseUrl('http://127.0.1.1:8000')).toBe(true);
        expect(isLoopbackBaseUrl('http://localhost:8000')).toBe(true);
        expect(isLoopbackBaseUrl('http://[::1]:8000')).toBe(true);
        expect(isLoopbackBaseUrl('http://192.168.1.5:8000')).toBe(false);
        expect(isLoopbackBaseUrl('')).toBe(false);
        expect(isLoopbackBaseUrl(null)).toBe(false);
    });
});

describe('createDrainingThrottle', () => {
    test('clears pending args before invoking callback so re-entrant run and throws behave cleanly', () => {
        const seen = [];
        const throttle = createDrainingThrottle((value) => {
            seen.push(value);
            if (value === 'first') {
                throttle.run('reentrant');
            } else if (value === 'boom') {
                throw new Error('callback failed');
            }
        }, 60_000);

        throttle.run('first');
        // Leading call ran synchronously and re-entrantly queued 'reentrant';
        // flush must drain 'reentrant' rather than dropping it.
        throttle.flush();
        expect(seen).toEqual(['first', 'reentrant']);

        // A throwing callback must not leave stale pending args that replay on flush.
        expect(() => throttle.run('boom')).toThrow('callback failed');
        throttle.flush();
        expect(seen).toEqual(['first', 'reentrant', 'boom']);
    });
});

describe('isValidHostLabel', () => {
    test('accepts letters, digits and hyphens', () => {
        expect(isValidHostLabel('eastus')).toBe(true);
        expect(isValidHostLabel('us-central1')).toBe(true);
        expect(isValidHostLabel('chutes-qwen-qwen3-embedding-8b')).toBe(true);
    });

    test('rejects anything that would change the host name', () => {
        expect(isValidHostLabel('east.us')).toBe(false);
        expect(isValidHostLabel('east/us')).toBe(false);
        expect(isValidHostLabel('east us')).toBe(false);
        expect(isValidHostLabel('-eastus')).toBe(false);
        expect(isValidHostLabel('')).toBe(false);
        expect(isValidHostLabel(undefined)).toBe(false);
        expect(isValidHostLabel(42)).toBe(false);
    });
});
