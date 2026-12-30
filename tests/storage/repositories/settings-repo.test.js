import fs from 'node:fs';
import path from 'node:path';
import { jest } from '@jest/globals';
import { CONTRACT_HARNESSES, makeTempFsEngineHarness, makeTempSqliteEngineHarness } from '../harness/contract-harness.js';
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

    test('patch preserves empty extension_settings sentinel, removes it on child add, and handles non-object transitions', async () => {
        await repo.save(h.handle, { user_name: 'tester', extension_settings: {} });
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester', extension_settings: {} });

        await repo.patch(h.handle, [{ op: 'add', path: '/extension_settings/extA', value: { enabled: true } }]);
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester', extension_settings: { extA: { enabled: true } } });

        await repo.patch(h.handle, [{ op: 'remove', path: '/extension_settings/extA' }]);
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester', extension_settings: {} });

        await repo.patch(h.handle, [{ op: 'replace', path: '/extension_settings', value: null }]);
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester', extension_settings: null });

        await repo.patch(h.handle, [{ op: 'replace', path: '/extension_settings', value: { extB: [1, 2] } }]);
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester', extension_settings: { extB: [1, 2] } });

        await repo.patch(h.handle, [{ op: 'remove', path: '/extension_settings' }]);
        expect(await repo.get(h.handle)).toEqual({ user_name: 'tester' });
    });
});

if (process.env.LUKER_SKIP_LOCAL_HARNESSES !== '1') {
    describe('SettingsRepo filesystem partial writes', () => {
        let h, repo, file;
        beforeEach(async () => {
            h = await makeTempFsEngineHarness();
            repo = new SettingsRepo({ engine: h.engine });
            file = path.join(h.dirs.root, 'settings.json');
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        test('one read and one full serialization, without round-tripping unrelated script data', async () => {
            const script = { content: '脚本'.repeat(128 * 1024) };
            const doc = { enabled: false, extension_settings: { script, other: [null, 1] } };
            await repo.save(h.handle, doc);
            const read = jest.spyOn(fs, 'readFileSync');
            const stringify = jest.spyOn(JSON, 'stringify');
            try {
                const result = await repo.patch(h.handle, [
                    { op: 'test', path: '/enabled', value: false },
                    { op: 'replace', path: '/enabled', value: true },
                ], { returnDoc: false });
                expect(result).toBeNull();
                expect(read.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
                expect(stringify.mock.calls.filter(([value]) => value?.content === script.content)).toHaveLength(0);
                expect(stringify.mock.calls.filter(([value]) => value?.extension_settings?.script)).toHaveLength(1);
            } finally {
                stringify.mockRestore();
                read.mockRestore();
            }
            expect(await repo.get(h.handle)).toEqual({ ...doc, enabled: true });
        });

        test('returned values cannot mutate the transaction snapshot and a replaced file is re-read', async () => {
            const doc = { plugin: { count: 1 }, enabled: false };
            await repo.save(h.handle, doc);
            await h.engine.withTransaction(h.handle, async tx => {
                const scope = { rootKeys: ['plugin'] };
                const first = await tx.getSettingsEntries(h.handle, scope);
                first.rows[0].doc.count = 99;
                const second = await tx.getSettingsEntries(h.handle, scope);
                expect(second.rows[0].doc.count).toBe(1);
                fs.writeFileSync(file + '.new', JSON.stringify({ ...doc, plugin: { count: 2 } }, null, 4));
                fs.renameSync(file + '.new', file);
                await tx.patchSettingsEntries(h.handle, {
                    upserts: [{ section: '', entryKey: 'enabled', docJson: 'true' }],
                });
            });
            expect(await repo.get(h.handle)).toEqual({ plugin: { count: 2 }, enabled: true });
        });

        test('concurrent edits preserve both namespaces and failed tests leave the file unchanged', async () => {
            await repo.save(h.handle, { extension_settings: { a: { x: 0 }, b: { y: 0 } } });
            await Promise.all(['a/x', 'b/y'].map(key => repo.patch(h.handle, [
                { op: 'replace', path: '/extension_settings/' + key, value: 1 },
            ], { returnDoc: false })));
            expect(await repo.get(h.handle)).toEqual({ extension_settings: { a: { x: 1 }, b: { y: 1 } } });
            const before = fs.readFileSync(file);
            await expect(repo.patch(h.handle, [
                { op: 'replace', path: '/extension_settings/a/x', value: 2 },
                { op: 'test', path: '/extension_settings/b/y', value: 99 },
            ])).rejects.toThrow(/json patch test failed/);
            expect(fs.readFileSync(file)).toEqual(before);
        });
    });

    describe('SettingsRepo SQLite WAL write amplification', () => {
        let h, repo;
        beforeEach(async () => {
            h = await makeTempSqliteEngineHarness();
            repo = new SettingsRepo({ engine: h.engine });
        });
        afterEach(async () => { if (h) await h.cleanup(); });

        test('patching one extension_settings namespace writes O(1) WAL bytes on a 500KB+ settings document', async () => {
            const bigPayload = 'p'.repeat(10 * 1024);
            const ext = { target_plugin: { counter: 1 } };
            for (let i = 0; i < 50; i++) {
                ext[`heavy_plugin_${i}`] = { blob: bigPayload, idx: i };
            }
            await repo.save(h.handle, { user_name: 'tester', extension_settings: ext });

            const db = h.engine._dbFor(h.handle);
            const walPath = path.join(h.dirs.root, 'luker-storage.sqlite-wal');
            db.pragma('wal_checkpoint(TRUNCATE)');
            const before = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;

            await repo.patch(
                h.handle,
                [{ op: 'replace', path: '/extension_settings/target_plugin/counter', value: 2 }],
                { returnDoc: false },
            );
            const walGrowth = fs.statSync(walPath).size - before;
            expect(walGrowth).toBeLessThan(64 * 1024);

            const field = await repo.getField(h.handle, '/extension_settings/target_plugin/counter');
            expect(field).toMatchObject({ exists: true, value: 2 });
        });
    });
}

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
