import { CONTRACT_HARNESSES } from '../harness/contract-harness.js';
import { SettingsRepo } from '../../../src/storage/repositories/settings-repo.js';
import { StatsRepo } from '../../../src/storage/repositories/stats-repo.js';
import { NotFoundError } from '../../../src/storage/errors.js';

const FIELD_DOCUMENT = JSON.parse(`{
    "user_name": "tester",
    "extension_settings": {
        "example": {
            "enabled": true,
            "disabled": false,
            "nullable": null,
            "count": 3,
            "text": "hello",
            "list": [1, "two"],
            "nested": {"a": 1},
            "empty": {},
            "a/b~c": "special",
            "__proto__": "own-key"
        },
        "array-namespace": [1, 2],
        "string-namespace": "leaf"
    }
}`);

describe.each(CONTRACT_HARNESSES)('SettingsRepo on $name', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new SettingsRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('get returns null when absent and save round-trips and overwrites', async () => {
        expect(await repo.get(h.handle)).toBeNull();
        await repo.save(h.handle, { user_avatar: 'a.png', power_user: { x: 1 } });
        expect(await repo.get(h.handle)).toEqual({ user_avatar: 'a.png', power_user: { x: 1 } });
        await repo.save(h.handle, { b: 2 });
        expect(await repo.get(h.handle)).toEqual({ b: 2 });
    });

    test('patch applies json-patch ops, throws on test failure, and throws NotFoundError when missing', async () => {
        await expect(repo.patch(h.handle, [{ op: 'replace', path: '/a', value: 1 }]))
            .rejects.toBeInstanceOf(NotFoundError);

        await repo.save(h.handle, { a: 1, b: { c: 2 } });
        const next = await repo.patch(h.handle, [
            { op: 'replace', path: '/a', value: 9 },
            { op: 'add', path: '/b/d', value: 3 },
        ]);
        expect(next).toEqual({ a: 9, b: { c: 2, d: 3 } });
        expect(await repo.get(h.handle)).toEqual({ a: 9, b: { c: 2, d: 3 } });

        await expect(repo.patch(h.handle, [{ op: 'test', path: '/a', value: 99 }]))
            .rejects.toThrow(/json patch test failed/);
    });

    test('getField and getFieldType preserve types, null vs missing, own keys, and updates', async () => {
        await repo.save(h.handle, FIELD_DOCUMENT);

        expect(await repo.getField(h.handle, '/extension_settings/example/nullable')).toMatchObject({ exists: true, value: null });
        expect(await repo.getField(h.handle, '/extension_settings/example/absent')).toEqual({ exists: false });
        expect(await repo.getField(h.handle, '/extension_settings/example/enabled')).toMatchObject({ exists: true, value: true, type: 'boolean' });
        expect(await repo.getField(h.handle, '/extension_settings/example/disabled')).toMatchObject({ exists: true, value: false, type: 'boolean' });
        expect(await repo.getField(h.handle, '/extension_settings/example/count')).toMatchObject({ exists: true, value: 3, type: 'number' });
        expect(await repo.getField(h.handle, '/extension_settings/example/list')).toMatchObject({ exists: true, value: [1, 'two'], type: 'array' });
        expect(await repo.getField(h.handle, '/extension_settings/example/nested')).toMatchObject({ exists: true, value: { a: 1 }, type: 'object' });
        expect(await repo.getField(h.handle, '/extension_settings/example/empty')).toMatchObject({ exists: true, value: {}, type: 'object' });
        expect(await repo.getField(h.handle, '/extension_settings/array-namespace/0')).toEqual({ exists: false });
        expect(await repo.getFieldType(h.handle, '/extension_settings/array-namespace/0')).toEqual({ exists: false });

        expect(await repo.getField(h.handle, '/extension_settings/example/a~1b~0c')).toMatchObject({ exists: true, value: 'special' });
        expect(await repo.getField(h.handle, '/extension_settings/example/__proto__')).toMatchObject({ exists: true, value: 'own-key' });

        expect(await repo.getFieldType(h.handle, '/extension_settings/example')).toEqual({ exists: true, type: 'object' });
        expect(await repo.getFieldType(h.handle, '/extension_settings/array-namespace')).toEqual({ exists: true, type: 'array' });
        expect(await repo.getFieldType(h.handle, '/extension_settings/string-namespace')).toEqual({ exists: true, type: 'string' });
        expect(await repo.getFieldType(h.handle, '/extension_settings/example/absent')).toEqual({ exists: false });

        await repo.save(h.handle, {
            ...FIELD_DOCUMENT,
            extension_settings: {
                ...FIELD_DOCUMENT.extension_settings,
                example: { ...FIELD_DOCUMENT.extension_settings.example, count: 9 },
            },
        });
        expect(await repo.getField(h.handle, '/extension_settings/example/count')).toMatchObject({ exists: true, value: 9 });
    });

    test('getField preserves quoted/JSON-like string values and special namespace keys verbatim', async () => {
        for (const value of ['"quoted"', '"unclosed', '"', '"[1,2]"', 'true', '']) {
            await repo.save(h.handle, { ...FIELD_DOCUMENT, username: value });
            expect(await repo.getField(h.handle, '/username')).toMatchObject({ exists: true, value, type: 'string' });
            expect(await repo.getFieldType(h.handle, '/username')).toEqual({ exists: true, type: 'string' });
        }

        const specialKeys = [
            ['a"b', 'a"b'],
            ['a\\b', 'a\\b'],
            ['a/b~c', 'a~1b~0c'],
            ['0', '0'],
            ['', ''],
            ['line\nbreak', 'line\nbreak'],
            ['tab\tkey', 'tab\tkey'],
            ['return\rkey', 'return\rkey'],
            ['back\bspace', 'back\bspace'],
            ['form\ffeed', 'form\ffeed'],
            ['unit\u001fseparator', 'unit\u001fseparator'],
        ];
        for (const [key, pointerSegment] of specialKeys) {
            const value = { enabled: true, text: 'exact namespace' };
            await repo.save(h.handle, { extension_settings: { [key]: value } });
            const pointer = `/extension_settings/${pointerSegment}`;
            expect(await repo.getField(h.handle, pointer)).toMatchObject({ exists: true, value, type: 'object' });
            expect(await repo.getFieldType(h.handle, pointer)).toEqual({ exists: true, type: 'object' });
        }
    });
});

describe.each(CONTRACT_HARNESSES)('StatsRepo on $name', ({ make }) => {
    let h, repo;
    beforeEach(async () => {
        h = await make();
        repo = new StatsRepo({ engine: h.engine });
    });
    afterEach(async () => { if (h) await h.cleanup(); });

    test('get returns null when absent and save round-trips and overwrites', async () => {
        expect(await repo.get(h.handle)).toBeNull();
        const doc = { 'foo.png': { user_msg_count: 5 }, timestamp: 12345 };
        await repo.save(h.handle, doc);
        expect(await repo.get(h.handle)).toEqual(doc);
        await repo.save(h.handle, { b: 2, timestamp: 2 });
        expect(await repo.get(h.handle)).toEqual({ b: 2, timestamp: 2 });
    });
});
