import { jest } from '@jest/globals';
import assert from 'node:assert/strict';

import {
    assembleCharacterRaw,
    buildCharacterProjection,
    buildCharacterSourceView,
    buildCharacterSourceViewWithParsed,
} from '../src/character-resource-view.js';
import { applyPatch } from '../public/scripts/util/fast-json-patch.js';

function roundTrip(raw) {
    const view = buildCharacterSourceView({ raw, account: 'u', avatar: 'Alice.png' });
    assert.equal(assembleCharacterRaw(view.rawLayout, view.values), raw);
    return view;
}

describe('character resource source views', () => {
    test('preserves whitespace, CRLF, escapes, Unicode, and V1 root fields exactly', () => {
        const raw = '{\r\n  "name": "A\\u0062c",\r\n  "description": "漢字 🙂",\r\n  "personality": "p",\r\n  "scenario": "s",\r\n  "first_mes": "hi",\r\n  "mes_example": ""\r\n}';
        const view = roundTrip(raw);
        assert.equal(view.values.get('/name'), '"A\\u0062c"');
        assert.equal(view.values.get('/description'), '"漢字 🙂"');
        assert.equal(view.values.get('/personality'), '"p"');
    });

    test('uses the last duplicate property and keeps earlier text literal', () => {
        const raw = '{"name":"first","name":"second","data":{"description":"old","description":"new","extensions":{"x":{"a":1},"x":{"b":2}}}}';
        const view = roundTrip(raw);
        assert.equal(view.values.get('/name'), '"second"');
        assert.equal(view.values.get('/data/description'), '"new"');
        assert.equal(view.values.get('/data/extensions/x'), '{"b":2}');
        assert.ok(view.rawLayout.some(part => typeof part === 'string' && part.includes('"first"')));
    });

    test('keeps unknown extension namespaces and embedded books as complete values', () => {
        const raw = '{"spec":"chara_card_v2","data":{"name":"A","character_book":{"name":"book","entries":[{"content":"x"}]},"extensions":{"tavern_helper":{"scripts":[{"content":"s"}]},"depth_prompt":{"depth":4}}}}';
        const view = roundTrip(raw);
        assert.equal(view.values.get('/data/extensions/tavern_helper'), '{"scripts":[{"content":"s"}]}');
        assert.equal(view.values.get('/data/extensions/depth_prompt'), '{"depth":4}');
        assert.equal(view.values.get('/data/character_book'), '{"name":"book","entries":[{"content":"x"}]}');
    });

    test('surfaces only effective field paths in the directory', () => {
        const raw = '{"name":"one","name":"two","data":{"extensions":{"a":1,"a":2}}}';
        const view = roundTrip(raw);
        assert.deepEqual(view.fields, [
            '/name',
            '/data/extensions/a',
        ]);
    });

    test('reconstructs legacy runtime objects from a lossless projection', () => {
        const raw = '{"spec":"chara_card_v2","data":{"name":"A","description":"d","tags":["navigation","coastal"],"extensions":{"keep":{"x":1}}}}';
        const data = JSON.parse(raw).data;
        const legacy = {
            avatar: 'A.png',
            spec: 'chara_card_v2',
            data,
            name: 'A',
            description: 'd',
            tags: data.tags,
            json_data: raw,
            date_added: 123,
            create_date: '2026-01-01T00:00:00.000Z',
            chat_size: 4,
            date_last_chat: 5,
            data_size: 6,
        };
        const projection = buildCharacterProjection({ raw, character: legacy });
        const runtime = applyPatch(JSON.parse(raw), projection.patch).newDocument;
        runtime.json_data = raw;
        const ordered = {};
        for (const key of projection.keyOrder) {
            if (Object.prototype.hasOwnProperty.call(runtime, key)) ordered[key] = runtime[key];
        }
        for (const key of Object.keys(runtime)) {
            if (!Object.prototype.hasOwnProperty.call(ordered, key)) ordered[key] = runtime[key];
        }
        expect(ordered).toEqual(legacy);
        expect(Object.keys(ordered)).toEqual(Object.keys(legacy));
    });

    test('keeps a root field whose value is shared with a nested field', () => {
        const raw = '{"spec":"chara_card_v2","data":{"name":"A","tags":[]}}';
        const tags = [];
        const legacy = {
            avatar: 'A.png',
            spec: 'chara_card_v2',
            data: { name: 'A', tags },
            name: 'A',
            tags,
            json_data: raw,
        };
        const projection = buildCharacterProjection({ raw, character: legacy });
        const runtime = applyPatch(JSON.parse(raw), projection.patch).newDocument;
        expect(runtime.tags).toEqual([]);
        expect(runtime.data.tags).toEqual([]);
        expect(projection.patch).toEqual(expect.arrayContaining([{ op: 'add', path: '/tags', value: [] }]));
    });

    test('rejects missing field values in a layout', () => {
        assert.throws(
            () => assembleCharacterRaw([{ literal: '{"x":' }, { path: '/x' }, { literal: '}' }], new Map()),
            error => error.code === 'read_conflict',
        );
    });
    test('preserves whitespace outside the root object', () => {
        const raw = ' \n{"name":"x","data":{}}\n ';
        const view = buildCharacterSourceView({ raw });
        expect(assembleCharacterRaw(view.rawLayout, view.values)).toBe(raw);
    });

    test('handles escaped quotes, backslashes, braces in strings, primitives, duplicate data, and pointer escapes losslessly', () => {
        const raw = [
            '{\n',
            '  "data": {"ignored": "{[}]"},\n',
            '  "spec": "chara_card_v3",\n',
            '  "num": -12.5e+2,\n',
            '  "flag": true,\n',
            '  "off": false,\n',
            '  "empty": null,\n',
            '  "a/b~c": "escaped\\\\\\"quote\\"\\\\",\n',
            '  "data": {\n',
            '    "name": "Card {1} [2]",\n',
            '    "tags": ["x\\\\", "y\\"z"],\n',
            '    "extensions": {\n',
            '      "ns/1~2": {"html": "<script>var s = \\"{}\\"</script>", "arr": [1, 2, {"k": "\\\\"}]},\n',
            '      "empty_obj": {},\n',
            '      "empty_arr": []\n',
            '    }\n',
            '  }\n',
            '}',
        ].join('');
        const view = roundTrip(raw);
        expect(view.values.get('/a~1b~0c')).toBe('"escaped\\\\\\"quote\\"\\\\"');
        expect(view.values.get('/num')).toBe('-12.5e+2');
        expect(view.values.get('/flag')).toBe('true');
        expect(view.values.get('/off')).toBe('false');
        expect(view.values.get('/empty')).toBe('null');
        expect(view.values.get('/data/name')).toBe('"Card {1} [2]"');
        expect(view.values.get('/data/extensions/ns~11~02')).toBe('{"html": "<script>var s = \\"{}\\"</script>", "arr": [1, 2, {"k": "\\\\"}]}');
        expect(view.values.get('/data/extensions/empty_obj')).toBe('{}');
        expect(view.values.get('/data/extensions/empty_arr')).toBe('[]');
        expect(view.values.has('/data/ignored')).toBe(false);
    });

    test('treats non-object data or extensions as leaf values and rejects invalid roots', () => {
        const leafRaw = '{"data":null,"other":1}';
        const leafView = roundTrip(leafRaw);
        expect(leafView.values.get('/data')).toBe('null');

        const nonObjExt = '{"data":{"extensions":[1,2,3]}}';
        const nonObjExtView = roundTrip(nonObjExt);
        expect(nonObjExtView.values.get('/data/extensions')).toBe('[1,2,3]');

        for (const bad of ['', '   ', '{invalid', '[]', '"str"', '42', 'null']) {
            expect(() => buildCharacterSourceView({ raw: bad })).toThrow();
        }
    });

    test('buildCharacterSourceViewWithParsed parses JSON once and buildCharacterProjection reuses parsed base', () => {
        const raw = '{"spec":"chara_card_v2","data":{"name":"A","tags":["t1"],"extensions":{"big":{"items":[1,2,3]}}}}';
        const parseSpy = jest.spyOn(JSON, 'parse');
        try {
            const { view, parsed } = buildCharacterSourceViewWithParsed({ raw });
            expect(parseSpy).toHaveBeenCalledTimes(1);
            expect(assembleCharacterRaw(view.rawLayout, view.values)).toBe(raw);
            expect(parsed).toEqual({
                spec: 'chara_card_v2',
                data: { name: 'A', tags: ['t1'], extensions: { big: { items: [1, 2, 3] } } },
            });

            parseSpy.mockClear();
            const stringifySpy = jest.spyOn(JSON, 'stringify');
            try {
                const runtime = {
                    ...parsed,
                    avatar: 'A.png',
                    name: 'A',
                    tags: parsed.data.tags,
                    data: {
                        ...parsed.data,
                        extensions: { ...parsed.data.extensions },
                    },
                    json_data: raw,
                };
                const projection = buildCharacterProjection({ raw, parsed, character: runtime });
                expect(parseSpy.mock.calls.map(call => call[0])).not.toContain(raw);
                expect(stringifySpy.mock.calls.map(call => call[0])).not.toContain(parsed);
                expect(stringifySpy.mock.calls.map(call => call[0])).not.toContain(parsed.data.extensions.big);

                const reconstructed = applyPatch(parsed, projection.patch).newDocument;
                reconstructed.json_data = raw;
                expect(reconstructed).toEqual(runtime);
            } finally {
                stringifySpy.mockRestore();
            }
        } finally {
            parseSpy.mockRestore();
        }
    });

});
