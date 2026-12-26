// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { createMessageEditorHandle } from '../../../public/scripts/message-takeover.js';
import { EditorOpsError, appendReasoning, appendText, applyPatch, deleteRange, insertAt, patchBySemantic, pipeFrom, replaceRange } from '../../../public/scripts/extensions/orchestrator/editor-ops.js';

describe('editor-ops/slicing', () => {
    function setup(initialText = '', initialReasoning = '') {
        const chat = [{ mes: initialText, extra: { reasoning: initialReasoning }, is_user: false }];
        const handle = createMessageEditorHandle({
            generationType: 'normal',
            originalText: initialText,
            originalReasoning: initialReasoning,
            flushIntervalMs: 0,
        });
        handle.setOnUpdate((text, reasoning) => {
            chat[0].mes = text;
            chat[0].extra.reasoning = reasoning;
        });
        return { chat, handle };
    }

    describe('appendText / appendReasoning', () => {
        test('appendText concatenates to current text', () => {
            const { chat, handle } = setup('Hello, ');
            appendText(handle, 'world.');
            expect(chat[0].mes).toBe('Hello, world.');
        });

        test('appendText with empty current text', () => {
            const { chat, handle } = setup('');
            appendText(handle, 'first');
            expect(chat[0].mes).toBe('first');
        });

        test('appendReasoning concatenates to current reasoning', () => {
            const { chat, handle } = setup('', 'first thought. ');
            appendReasoning(handle, 'second thought.');
            expect(chat[0].extra.reasoning).toBe('first thought. second thought.');
        });
    });

    describe('insertAt', () => {
        test('inserts at given offset', () => {
            const { chat, handle } = setup('Hello world.');
            insertAt(handle, 6, 'beautiful ');
            expect(chat[0].mes).toBe('Hello beautiful world.');
        });

        test('inserts at offset 0 (prepend)', () => {
            const { chat, handle } = setup('world.');
            insertAt(handle, 0, 'Hello, ');
            expect(chat[0].mes).toBe('Hello, world.');
        });

        test('inserts at end (equivalent to append)', () => {
            const { chat, handle } = setup('Hello');
            insertAt(handle, 5, ' there');
            expect(chat[0].mes).toBe('Hello there');
        });

        test('rejects negative offset', () => {
            const { handle } = setup('text');
            expect(() => insertAt(handle, -1, 'x')).toThrow(
                expect.objectContaining({ name: 'EditorOpsError', code: 'invalid_offset' }),
            );
        });

        test('rejects offset > text length', () => {
            const { handle } = setup('text');
            expect(() => insertAt(handle, 99, 'x')).toThrow(
                expect.objectContaining({ code: 'invalid_offset' }),
            );
        });
    });

    describe('replaceRange', () => {
        test('replaces a range with new text', () => {
            const { chat, handle } = setup('Hello, old world.');
            replaceRange(handle, 7, 10, 'new');
            expect(chat[0].mes).toBe('Hello, new world.');
        });

        test('replace with empty string deletes', () => {
            const { chat, handle } = setup('Hello, gone world.');
            replaceRange(handle, 7, 12, '');
            expect(chat[0].mes).toBe('Hello, world.');
        });

        test('rejects end < start', () => {
            const { handle } = setup('text');
            expect(() => replaceRange(handle, 3, 1, 'x')).toThrow(
                expect.objectContaining({ code: 'invalid_offset' }),
            );
        });

        test('rejects out-of-range bounds', () => {
            const { handle } = setup('text');
            expect(() => replaceRange(handle, 0, 99, 'x')).toThrow(
                expect.objectContaining({ code: 'invalid_offset' }),
            );
        });
    });

    describe('deleteRange', () => {
        test('deletes a range', () => {
            const { chat, handle } = setup('Hello, junk world.');
            deleteRange(handle, 5, 11);
            expect(chat[0].mes).toBe('Hello world.');
        });

        test('rejects out-of-range', () => {
            const { handle } = setup('text');
            expect(() => deleteRange(handle, 0, 99)).toThrow(
                expect.objectContaining({ code: 'invalid_offset' }),
            );
        });
    });
});

describe('editor-ops/context-replace', () => {
    function setup(initialText = '') {
        const chat = [{ mes: initialText, extra: { reasoning: '' }, is_user: false }];
        const handle = createMessageEditorHandle({
            generationType: 'normal',
            originalText: initialText,
            flushIntervalMs: 0,
        });
        handle.setOnUpdate((text, reasoning) => {
            chat[0].mes = text;
            chat[0].extra.reasoning = reasoning;
        });
        return { chat, handle };
    }

    describe('context_replace patch (via applyPatch)', () => {
        test('replaces unique oldString with newString', () => {
            const { chat, handle } = setup('The cat sat on the mat.');
            applyPatch(handle, { kind: 'context_replace', oldString: 'cat', newString: 'dog' });
            expect(chat[0].mes).toBe('The dog sat on the mat.');
        });

        test('throws patch_not_found if oldString missing', () => {
            const { handle } = setup('Hello world.');
            expect(() => applyPatch(handle, { kind: 'context_replace', oldString: 'xyzzy', newString: 'foo' })).toThrow(
                expect.objectContaining({ name: 'EditorOpsError', code: 'patch_not_found' }),
            );
        });

        test('throws patch_ambiguous when oldString matches multiple locations', () => {
            const { handle } = setup('The cat saw another cat.');
            expect(() => applyPatch(handle, { kind: 'context_replace', oldString: 'cat', newString: 'dog' })).toThrow(
                expect.objectContaining({ code: 'patch_ambiguous' }),
            );
        });

        test('patch_ambiguous message directs caller to expand context', () => {
            const { handle } = setup('cat cat cat');
            try {
                applyPatch(handle, { kind: 'context_replace', oldString: 'cat', newString: 'dog' });
                throw new Error('expected throw');
            } catch (err) {
                expect(err.code).toBe('patch_ambiguous');
                expect(err.message).toMatch(/(extend|expand).*context/i);
            }
        });

        test('uniquely-resolving oldString with surrounding context succeeds', () => {
            // Same target word appears multiple times; caller must include
            // enough surrounding context for the `oldString` to match exactly once.
            const { chat, handle } = setup('The cat saw another cat. The dog barked.');
            applyPatch(handle, {
                kind: 'context_replace',
                oldString: 'another cat.',
                newString: 'another dog.',
            });
            expect(chat[0].mes).toBe('The cat saw another dog. The dog barked.');
        });

        test('no normalization (whitespace, case, indent are strict)', () => {
            const { handle } = setup('Hello World.');
            expect(() => applyPatch(handle, { kind: 'context_replace', oldString: 'hello world.', newString: 'hi' })).toThrow(
                expect.objectContaining({ code: 'patch_not_found' }),
            );
        });

        test('empty oldString throws patch_not_found', () => {
            const { handle } = setup('text');
            expect(() => applyPatch(handle, { kind: 'context_replace', oldString: '', newString: 'x' })).toThrow(
                expect.objectContaining({ code: 'patch_not_found' }),
            );
        });

        test('occurrence field is ignored if supplied (no longer part of contract)', () => {
            // Older clients may still emit `occurrence` — it must not influence
            // the unique-match requirement: if oldString is unique, succeed; if
            // not, fail with patch_ambiguous regardless of the supplied occurrence.
            const { chat, handle } = setup('The cat sat.');
            applyPatch(handle, { kind: 'context_replace', oldString: 'cat', newString: 'dog', occurrence: 1 });
            expect(chat[0].mes).toBe('The dog sat.');

            const { handle: h2 } = setup('cat cat');
            expect(() => applyPatch(h2, { kind: 'context_replace', oldString: 'cat', newString: 'dog', occurrence: 2 })).toThrow(
                expect.objectContaining({ code: 'patch_ambiguous' }),
            );
        });
    });

    describe('patchBySemantic — sugar for context_replace', () => {
        test('equivalent to applyPatch with kind=context_replace', () => {
            const { chat, handle } = setup('alpha beta gamma.');
            patchBySemantic(handle, { oldString: 'beta', newString: 'BETA' });
            expect(chat[0].mes).toBe('alpha BETA gamma.');
        });

        test('multiple matches require expanding context (no occurrence escape)', () => {
            const { handle } = setup('x x x');
            expect(() => patchBySemantic(handle, { oldString: 'x', newString: 'Y' })).toThrow(
                expect.objectContaining({ code: 'patch_ambiguous' }),
            );
        });
    });
});

describe('editor-ops/error', () => {
    describe('EditorOpsError', () => {
        test('stores code, message, details', () => {
            const e = new EditorOpsError('invalid_offset', 'offset 99 out of range', { details: { offset: 99 } });
            expect(e).toBeInstanceOf(Error);
            expect(e.name).toBe('EditorOpsError');
            expect(e.code).toBe('invalid_offset');
            expect(e.message).toBe('offset 99 out of range');
            expect(e.details).toEqual({ offset: 99 });
        });
    });
});

describe('editor-ops/patch', () => {
    function setup(initialText = '') {
        const chat = [{ mes: initialText, extra: { reasoning: '' }, is_user: false }];
        const handle = createMessageEditorHandle({
            generationType: 'normal',
            originalText: initialText,
            flushIntervalMs: 0,
        });
        handle.setOnUpdate((text, reasoning) => {
            chat[0].mes = text;
            chat[0].extra.reasoning = reasoning;
        });
        return { chat, handle };
    }

    describe('applyPatch — low-level kinds', () => {
        test('replace_range', () => {
            const { chat, handle } = setup('Hello, old world.');
            applyPatch(handle, { kind: 'replace_range', start: 7, end: 10, text: 'new' });
            expect(chat[0].mes).toBe('Hello, new world.');
        });

        test('insert_at', () => {
            const { chat, handle } = setup('Hello world.');
            applyPatch(handle, { kind: 'insert_at', offset: 6, text: 'big ' });
            expect(chat[0].mes).toBe('Hello big world.');
        });

        test('delete_range', () => {
            const { chat, handle } = setup('Hello, junk world.');
            applyPatch(handle, { kind: 'delete_range', start: 5, end: 11 });
            expect(chat[0].mes).toBe('Hello world.');
        });

        test('array of patches applies in order', () => {
            const { chat, handle } = setup('aaa bbb ccc');
            applyPatch(handle, [
                { kind: 'replace_range', start: 0, end: 3, text: 'AAA' },
                { kind: 'insert_at', offset: 11, text: ' done' },
            ]);
            expect(chat[0].mes).toBe('AAA bbb ccc done');
        });

        test('unknown kind throws', () => {
            const { handle } = setup('text');
            expect(() => applyPatch(handle, { kind: 'nonsense' })).toThrow(EditorOpsError);
        });
    });
});

describe('editor-ops/pipe-from', () => {
    function setup({ initialText = '', generationType = 'normal' } = {}) {
        const chat = [{ mes: initialText, extra: { reasoning: '' }, is_user: false }];
        const handle = createMessageEditorHandle({
            generationType,
            originalText: initialText,
            flushIntervalMs: 0,
        });
        handle.setOnUpdate((text, reasoning) => {
            chat[0].mes = text;
            chat[0].extra.reasoning = reasoning;
        });
        return { chat, handle };
    }

    async function* fakeStream(chunks) {
        for (const chunk of chunks) {
            yield chunk;
        }
    }

    describe('pipeFrom', () => {
        test('append mode (default): concatenates text deltas to current text', async () => {
            const { chat, handle } = setup({ initialText: 'pre: ' });
            await pipeFrom(handle, fakeStream([
                { type: 'text', delta: 'hello' },
                { type: 'text', delta: ', ' },
                { type: 'text', delta: 'world.' },
            ]));
            expect(chat[0].mes).toBe('pre: hello, world.');
        });

        test('reasoning deltas append to reasoning regardless of mode', async () => {
            const { chat, handle } = setup({});
            await pipeFrom(handle, fakeStream([
                { type: 'reasoning', delta: 'think a. ' },
                { type: 'text', delta: 'visible' },
                { type: 'reasoning', delta: 'think b.' },
            ]), { mode: 'append' });
            expect(chat[0].mes).toBe('visible');
            expect(chat[0].extra.reasoning).toBe('think a. think b.');
        });

        test('replace mode: clears text then appends', async () => {
            const { chat, handle } = setup({ initialText: 'old draft' });
            await pipeFrom(handle, fakeStream([
                { type: 'text', delta: 'new ' },
                { type: 'text', delta: 'draft' },
            ]), { mode: 'replace' });
            expect(chat[0].mes).toBe('new draft');
        });

        test('replace mode rejected during continue', async () => {
            const { handle } = setup({ initialText: 'prefix', generationType: 'continue' });
            await expect(pipeFrom(handle, fakeStream([{ type: 'text', delta: 'x' }]), { mode: 'replace' }))
                .rejects.toEqual(expect.objectContaining({ code: 'invalid_op_for_continue' }));
        });

        test('ignores unknown chunk types silently', async () => {
            const { chat, handle } = setup({});
            await pipeFrom(handle, fakeStream([
                { type: 'text', delta: 'a' },
                { type: 'mystery', delta: 'ignored' },
                { type: 'text', delta: 'b' },
            ]));
            expect(chat[0].mes).toBe('ab');
        });

        test('does not auto-commit', async () => {
            const { handle } = setup({});
            await pipeFrom(handle, fakeStream([{ type: 'text', delta: 'x' }]));
            expect(() => handle.setText('y')).not.toThrow();
        });

        test('propagates stream rejection with same error instance', async () => {
            const { handle } = setup({});
            const boom = new Error('upstream boom');
            async function* failingStream() {
                yield { type: 'text', delta: 'a' };
                throw boom;
            }
            await expect(pipeFrom(handle, failingStream())).rejects.toBe(boom);
        });
    });
});
