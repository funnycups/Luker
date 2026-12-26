import { describe, test, expect } from '@jest/globals';
import PNGtext from 'png-chunk-text';

import encodePng from '../../src/png/encode.js';
import extractPng from '../../src/png/extract.js';
import * as characterCard from '../../src/character-card-parser.js';
import { collectChanges, MISSING } from '../../src/sync/conflict-diff/changes.js';
import { createBuilder } from '../../src/sync/conflict-diff/tree.js';
import {
    MAX_CELL_CHARS,
    MAX_LINE_ROWS,
    cellPage,
    lineHunks,
    lineRows,
    pageLines,
    valueMeta,
    withContext,
} from '../../src/sync/conflict-diff/values.js';
import { buildConflictView, readConflictValue } from '../../src/sync/conflict-diff/index.js';

const childByKey = (change, key) => change.children.find(child => String(child.key) === String(key));
const bytes = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
const transparentPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const card = (name, description) => Buffer.from(characterCard.write(transparentPng, JSON.stringify({
    spec: 'chara_card_v2',
    data: { name, description },
})));
const pngWithRawCardText = (keyword, rawText) => {
    const chunks = extractPng(transparentPng);
    chunks.splice(-1, 0, PNGtext.encode(keyword, Buffer.from(rawText, 'utf8').toString('base64')));
    return Buffer.from(encodePng(chunks));
};
const viewOf = (path, left, right) => buildConflictView({ path, left: bytes(left), right: bytes(right) }).view;
const find = (nodes, label) => {
    for (const node of nodes ?? []) {
        if (node.label === label) return node;
        const found = find(node.children, label);
        if (found) return found;
    }
    return null;
};
const world = content => ({
    entries: { 0: { uid: 1, displayIndex: 0, comment: 'Alpha', content, key: ['a'] } },
});

describe('collectChanges', () => {
    test('reports changed fields, equal objects, primitive arrays, and added objects/roots from MISSING', () => {
        expect(collectChanges({ a: [1, 2] }, { a: [1, 2] })).toBeNull();

        const change = collectChanges({ a: 1 }, { a: 2 });
        expect(change).toMatchObject({ type: 'object', status: 'changed' });
        expect(change.children).toHaveLength(1);
        expect(change.children[0]).toMatchObject({ type: 'field', key: 'a', status: 'changed', before: 1, after: 2 });

        expect(collectChanges(['a', 'b'], ['a', 'b', 'c']))
            .toMatchObject({ type: 'field', status: 'changed', before: ['a', 'b'], after: ['a', 'b', 'c'] });

        const addedObj = childByKey(collectChanges({}, { created: { a: 1, b: 2 } }), 'created');
        expect(addedObj).toMatchObject({ type: 'object', key: 'created', status: 'added' });
        expect(addedObj.children).toHaveLength(2);
        expect(addedObj.children.every(child => child.status === 'added')).toBe(true);

        const missingObj = collectChanges(MISSING, { a: 1 });
        expect(missingObj).toMatchObject({ type: 'object', status: 'added' });
        expect(missingObj.children[0]).toMatchObject({ key: 'a', status: 'added', after: 1 });
        expect(missingObj).not.toHaveProperty('before');

        const missingArr = collectChanges(MISSING, [{ id: 'a', value: 1 }], { idFields: ['id'] });
        expect(missingArr).toMatchObject({ type: 'array', status: 'added' });
        expect(missingArr.children[0]).toMatchObject({ type: 'item', key: 'a', status: 'added' });
        expect(childByKey(missingArr.children[0], 'value')).toMatchObject({ status: 'added', after: 1 });
    });

    test('aligns object arrays by identifier and falls back positionally for duplicate or missing ids', () => {
        const byId = collectChanges(
            [{ identifier: 'a', name: 'A', content: 'one' }, { identifier: 'b', name: 'B', content: 'two' }],
            [{ identifier: 'a', name: 'A', content: 'ONE' }, { identifier: 'b', name: 'B', content: 'two' }],
            { path: 'prompts', idFields: ['identifier'] },
        );
        expect(byId.type).toBe('array');
        expect(byId.children).toHaveLength(1);
        expect(byId.children[0]).toMatchObject({ type: 'item', key: 'a', status: 'changed' });
        expect(byId.children[0].children[0]).toMatchObject({ key: 'content', before: 'one', after: 'ONE' });

        const dup = collectChanges(
            [{ id: 'x', value: 1 }, { id: 'x', value: 2 }],
            [{ id: 'x', value: 1 }, { id: 'x', value: 3 }],
            { idFields: ['id'] },
        );
        expect(dup.children.map(child => child.key)).toEqual([1]);
        expect(dup.children[0].children[0]).toMatchObject({ key: 'value', before: 2, after: 3 });

        const missingId = collectChanges(
            [{ id: 'x', value: 1 }, { value: 2 }],
            [{ id: 'x', value: 1 }, { value: 3 }],
            { idFields: ['id'] },
        );
        expect(missingId.children.map(child => child.key)).toEqual([1]);
        expect(missingId.children[0]).toMatchObject({ type: 'item', status: 'changed' });
    });

    test('distinguishes moves, insertions, and moves combined with field edits', () => {
        const moveOnly = collectChanges(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            [{ id: 'b' }, { id: 'c' }, { id: 'a' }],
            { idFields: ['id'] },
        );
        const movedA = childByKey(moveOnly, 'a');
        expect(movedA).toMatchObject({ type: 'item', status: 'moved', move: { from: 1, to: 3 } });
        expect(movedA.children ?? []).toHaveLength(0);

        const inserted = collectChanges(
            [{ id: 'a' }, { id: 'b' }],
            [{ id: 'a' }, { id: 'x' }, { id: 'b' }],
            { idFields: ['id'] },
        );
        expect(inserted.children.map(child => [child.key, child.status])).toEqual([['x', 'added']]);
        expect(inserted.children.some(child => child.move)).toBe(false);

        const movedEdited = collectChanges(
            [{ id: 'a', value: 1 }, { id: 'b', value: 2 }],
            [{ id: 'b', value: 2 }, { id: 'a', value: 9 }],
            { idFields: ['id'] },
        );
        const editedA = childByKey(movedEdited, 'a');
        expect(editedA).toMatchObject({ type: 'item', status: 'changed', move: { from: 1, to: 2 } });
        expect(editedA.children[0]).toMatchObject({ key: 'value', before: 1, after: 9 });
    });
});

describe('conflict view tree', () => {
    test('assigns deterministic ids, counts leaves, drops empties, keeps added empties, and resolves hunks', () => {
        const buildSample = () => {
            const builder = createBuilder();
            const prompts = builder.section({
                label: 'Prompts',
                children: [
                    builder.item({
                        label: 'A',
                        translateLabel: false,
                        children: [
                            builder.field({ label: 'Content', status: 'changed', before: 'one\ntwo', after: 'one\nthree' }),
                            builder.field({ label: 'Depth', status: 'changed', before: 1, after: 2 }),
                        ],
                    }),
                    builder.item({ label: 'B', translateLabel: false, status: 'moved', move: { from: 1, to: 2 }, children: [] }),
                ],
            });
            return builder.finalize([prompts]);
        };

        const { sections, values } = buildSample();
        expect(JSON.stringify(sections)).toBe(JSON.stringify(buildSample().sections));
        expect(sections).toHaveLength(1);
        expect(sections[0]).toMatchObject({ id: '0', meta: { changed: 2, leaves: 3 } });
        expect(sections[0].children[0]).toMatchObject({ id: '1', meta: { changed: 2, leaves: 2 } });
        expect(sections[0].children[1]).toMatchObject({ id: '4', status: 'moved', meta: { changed: 1, leaves: 1, move: { from: 1, to: 2 } } });
        expect(sections[0].children[1]).not.toHaveProperty('value');
        expect(values.get('2')()).toMatchObject({ mode: 'lines' });
        expect(values.get('3')()).toEqual({ mode: 'cells', before: '1', after: '2' });
        expect(values.has('4')).toBe(false);

        const b2 = createBuilder();
        const empty = b2.section({ label: 'Empty', children: [b2.section({ label: 'Nested', children: [] })] });
        const unchanged = b2.item({ label: 'A', status: 'changed', children: [] });
        expect(b2.finalize([empty, unchanged]).sections).toEqual([]);

        const b3 = createBuilder();
        const added = b3.item({ label: 'New entry', translateLabel: false, status: 'added', children: [] });
        expect(b3.finalize([b3.section({ label: 'Entries', children: [added] })]).sections[0].children[0].meta)
            .toMatchObject({ changed: 1, leaves: 1 });

        const b4 = createBuilder();
        const rows = [
            { kind: 'removed', text: 'old', leftLine: 4 },
            { kind: 'added', text: 'new', rightLine: 4 },
        ];
        const hunk = b4.lines({ label: 'Lines', status: 'changed', lines: { from: 4, to: 4 }, rows });
        const res4 = b4.finalize([b4.section({ label: 'Changes', children: [hunk] })]);
        expect(res4.sections[0].children[0]).toMatchObject({ type: 'field', value: { kind: 'lines' }, meta: { lines: { from: 4, to: 4 } } });
        expect(res4.values.get(res4.sections[0].children[0].id)()).toEqual({ mode: 'lines', rows });
    });
});

describe('conflict diff values', () => {
    test('pages cells respecting surrogate pairs, end-of-value, and missing sides', () => {
        const longPage = cellPage('x'.repeat(10_000), 0);
        expect(longPage.text).toHaveLength(MAX_CELL_CHARS);
        expect(longPage).toMatchObject({ chars: 10_000, bytes: 10_000, nextOffset: MAX_CELL_CHARS, missing: false });

        const surrogateText = `${'a'.repeat(MAX_CELL_CHARS - 1)}😀${'b'.repeat(10)}`;
        const surrogatePage = cellPage(surrogateText, 0);
        expect(surrogatePage.text).toHaveLength(MAX_CELL_CHARS + 1);
        expect(surrogatePage.text.endsWith('😀')).toBe(true);
        expect(surrogatePage.nextOffset).toBe(MAX_CELL_CHARS + 1);

        expect(cellPage('abc', 0)).toMatchObject({ text: 'abc', chars: 3, bytes: 3, nextOffset: null, missing: false });
        expect(cellPage('abc', 3)).toMatchObject({ text: '', nextOffset: null });
        expect(cellPage(undefined, 0)).toMatchObject({ text: '', chars: 0, bytes: 0, missing: true, nextOffset: null });
    });

    test('classifies valueMeta, builds line rows/context/hunks, and pages/truncates oversized lines', () => {
        expect(valueMeta('one\ntwo', 'one\nthree')).toMatchObject({ kind: 'text' });
        expect(valueMeta('x'.repeat(600), 'y'.repeat(600))).toMatchObject({ kind: 'scalar' });
        expect(valueMeta(undefined, 'one\ntwo')).toMatchObject({
            kind: 'scalar',
            before: { missing: true, chars: 0 },
            after: { missing: false, chars: 7 },
        });

        expect(lineRows('a\nb\nc', 'a\nx\nc').map(row => [row.kind, row.leftLine, row.rightLine, row.text])).toEqual([
            ['context', 1, 1, 'a'],
            ['removed', 2, undefined, 'b'],
            ['added', undefined, 2, 'x'],
            ['context', 3, 3, 'c'],
        ]);

        const doc12 = Array.from({ length: 12 }, (_, index) => `line ${index}`).join('\n');
        const ctxRows = withContext(lineRows(doc12, doc12.replace('line 6', 'changed')));
        expect(ctxRows[0]).toMatchObject({ kind: 'skipped', count: 3 });
        expect(ctxRows.at(-1)).toMatchObject({ kind: 'skipped', count: 2 });
        expect(ctxRows.filter(row => row.kind === 'removed')).toHaveLength(1);
        expect(ctxRows.filter(row => row.kind === 'added')).toHaveLength(1);
        expect(ctxRows.filter(row => row.kind === 'context').length).toBeGreaterThanOrEqual(6);

        const doc20 = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
        const hunks = lineHunks(withContext(lineRows(doc20, doc20.replace('line 2', 'changed two').replace('line 15', 'changed fifteen'))));
        expect(hunks).toHaveLength(2);
        expect(hunks[0].lines.from).toBe(1);
        expect(hunks[1].lines.to).toBe(19);
        expect(hunks[0].rows.some(row => row.text === 'changed two')).toBe(true);

        const manyRows = Array.from({ length: 250 }, (_, index) => ({ kind: 'context', text: `line ${index}`, leftLine: index + 1, rightLine: index + 1 }));
        const first = pageLines(manyRows, 0);
        expect(first.rows).toHaveLength(MAX_LINE_ROWS);
        expect(first).toMatchObject({ rowTotal: 250, nextOffset: MAX_LINE_ROWS });
        const second = pageLines(manyRows, MAX_LINE_ROWS);
        expect(second.rows).toHaveLength(50);
        expect(second.nextOffset).toBeNull();

        const oversized = pageLines([{ kind: 'added', text: 'x'.repeat(10_000), rightLine: 1 }], 0);
        expect(oversized.rows[0].text).toHaveLength(MAX_CELL_CHARS);
        expect(oversized.rows[0]).toMatchObject({ truncated: true, chars: 10_000, bytes: 10_000 });
    });
});

describe('buildConflictView & readConflictValue', () => {
    test('detects identical, deleted, structured, fallback text, character/image, and unreadable secrets kinds', () => {
        const text = JSON.stringify(world('same'));
        expect(viewOf('worlds/w.json', text, text)).toMatchObject({ kind: 'worldbook', identical: true, totalChanges: 0, sections: [] });
        expect(buildConflictView({ path: 'worlds/w.json', left: null, right: bytes(world('x')) }).view)
            .toMatchObject({ kind: 'worldbook', deleted: 'left', totalChanges: 0, sections: [] });

        const preset = { prompts: [{ identifier: 'a', name: 'A' }], prompt_order: [] };
        expect(viewOf('presets/p.json', preset, { ...preset, prompts: [{ identifier: 'a', name: 'B' }] }).kind).toBe('preset');
        expect(viewOf('worlds/w.json', world('a'), world('b')).kind).toBe('worldbook');
        expect(viewOf('settings.json', { a: 1 }, { a: 2 }).kind).toBe('settings');
        expect(viewOf('data.json', { a: 1 }, { a: 2 }).kind).toBe('json');
        expect(viewOf('notes.txt', 'a\nb', 'a\nc').kind).toBe('text');
        expect(viewOf('archive.bin', 'a', 'b').kind).toBe('binary');

        expect(viewOf('data.json', '{not json', '{}').kind).toBe('text');
        expect(viewOf('chats/c.jsonl', '{not json', '{}').kind).toBe('text');
        expect(viewOf('chats/c.jsonl', JSON.stringify({ mes: 'a', send_date: '1' }), JSON.stringify({ mes: 'b', send_date: '1' })).kind).toBe('chat');

        const charView = buildConflictView({ path: 'characters/Alice.png', left: card('Alice', 'first'), right: card('Alice', 'second') }).view;
        expect(charView).toMatchObject({ kind: 'character', imageDiffers: false });
        expect(find(charView.sections, 'Profile')).toBeTruthy();
        expect(find(charView.sections, 'Description')).toBeTruthy();

        const badCardView = buildConflictView({
            path: 'characters/Alice.png',
            left: pngWithRawCardText('ccv3', '{not json'),
            right: pngWithRawCardText('ccv3', '{still not json'),
        }).view;
        expect(badCardView).toMatchObject({ kind: 'image', imageDiffers: false, sections: [] });

        expect(viewOf('secrets.json', '{not json', '{}')).toMatchObject({ kind: 'secrets', unreadable: true, sections: [] });
    });

    test('keeps values lazy in view, pages long values via readConflictValue, and rejects invalid ids/offsets', () => {
        const marker = 'UNIQUE_PROMPT_BODY_MARKER';
        const leftPreset = { prompts: [{ identifier: 'a', name: 'A', content: marker }], prompt_order: [] };
        const rightPreset = { prompts: [{ identifier: 'a', name: 'A', content: `${marker} changed` }], prompt_order: [] };
        const { view, values } = buildConflictView({ path: 'presets/p.json', left: bytes(leftPreset), right: bytes(rightPreset) });
        expect(JSON.stringify(view)).not.toContain(marker);
        const contentNode = find(view.sections, 'Content');
        expect(contentNode.value).toEqual({ kind: 'scalar' });
        expect(values.get(contentNode.id)()).toMatchObject({ mode: 'cells', before: marker });

        const leftW = bytes(world('x'.repeat(10_000)));
        const rightW = bytes(world('y'.repeat(10_000)));
        const { view: wView } = buildConflictView({ path: 'worlds/w.json', left: leftW, right: rightW });
        const wContent = find(wView.sections, 'Content');
        const first = readConflictValue({ path: 'worlds/w.json', left: leftW, right: rightW, nodeId: wContent.id, offset: 0 });
        expect(first).toMatchObject({ mode: 'cells', offset: 0, nextOffset: 4000 });
        expect(first.before.text).toHaveLength(4000);
        expect(first.after.text).toHaveLength(4000);
        const second = readConflictValue({ path: 'worlds/w.json', left: leftW, right: rightW, nodeId: wContent.id, offset: 4000 });
        expect(second.before.text[0]).toBe('x');
        expect(second.after.text[0]).toBe('y');

        expect(() => readConflictValue({ path: 'worlds/w.json', left: leftW, right: rightW, nodeId: '999999', offset: 0 }))
            .toThrow(expect.objectContaining({ code: 'UNKNOWN_NODE' }));
        expect(() => readConflictValue({ path: 'worlds/w.json', left: leftW, right: rightW, nodeId: wContent.id, offset: -1 }))
            .toThrow(expect.objectContaining({ code: 'INVALID_OFFSET' }));
    });
});
