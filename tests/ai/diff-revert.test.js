import YAML from 'yaml';

import {
    buildResourceUnifiedDiff,
    canonicalizeForDiff,
    computeThreeWayRevert,
} from '../../src/ai/diff-revert.js';

describe('src/ai/diff-revert', () => {
    describe('canonicalizeForDiff', () => {
        test('losslessly round-trips tricky JSON scalar, collection, regex, HTML, CRLF, and Unicode values', () => {
            const payload = {
                numericString: '00123',
                boolFalse: false,
                nullValue: null,
                emptyArray: [],
                emptyObject: {},
                emptyString: '',
                regexBackslashes: '\\d+\\s+(?<token>[a-z_]+)\\n\\t\\\\',
                htmlTrailingSpaces: '<div>hello   \n  <span>world  </span>  \n</div>',
                crlfText: 'line1\r\nline2\r\nline3',
                unicode: '你好世界 🎭 café naïve \u200b',
                nested: {
                    z: 1,
                    a: ['007', false, null, {}, []],
                },
            };

            const canonical = canonicalizeForDiff('json', payload);
            expect(typeof canonical).toBe('string');

            const roundTripped = YAML.parse(canonical);
            expect(roundTripped).toStrictEqual(payload);
            expect(typeof roundTripped.numericString).toBe('string');
            expect(roundTripped.numericString).toBe('00123');
            expect(roundTripped.boolFalse).toBe(false);
            expect(roundTripped.nullValue).toBeNull();
            expect(roundTripped.emptyArray).toEqual([]);
            expect(roundTripped.emptyObject).toEqual({});
            expect(roundTripped.regexBackslashes).toBe(payload.regexBackslashes);
            expect(roundTripped.htmlTrailingSpaces).toBe(payload.htmlTrailingSpaces);
            expect(roundTripped.crlfText).toBe(payload.crlfText);
            expect(roundTripped.unicode).toBe(payload.unicode);
        });

        test('produces identical output regardless of object key insertion order', () => {
            const first = { b: 2, a: { y: true, x: 'hello' } };
            const second = { a: { x: 'hello', y: true }, b: 2 };

            expect(canonicalizeForDiff('json', first)).toBe(canonicalizeForDiff('json', second));
        });

        test('normalizes CRLF to LF for text resources', () => {
            expect(canonicalizeForDiff('text', 'alpha\r\nbeta\r\ngamma')).toBe('alpha\nbeta\ngamma');
        });

        test('throws on unsupported resource kind', () => {
            expect(() => canonicalizeForDiff('binary', 'abc')).toThrow();
        });
    });

    describe('buildResourceUnifiedDiff', () => {
        test('emits unified diff expanding multiline JSON prose cleanly', () => {
            const beforeSnapshot = {
                existed: true,
                kind: 'json',
                value: {
                    description: 'Line 1\nLine 2 original\nLine 3\nLine 4',
                    temperature: 0.7,
                },
            };
            const afterSnapshot = {
                existed: true,
                kind: 'json',
                value: {
                    description: 'Line 1\nLine 2 updated\nLine 3\nLine 4',
                    temperature: 0.9,
                },
            };

            const patch = buildResourceUnifiedDiff({
                path: '/preset/openai/Default.json',
                beforeSnapshot,
                afterSnapshot,
            });

            expect(patch).toContain('--- /preset/openai/Default.json');
            expect(patch).toContain('+++ /preset/openai/Default.json');
            expect(patch).toContain('-  Line 2 original');
            expect(patch).toContain('+  Line 2 updated');
            expect(patch).toContain('-temperature: 0.7');
            expect(patch).toContain('+temperature: 0.9');
        });

        test('returns empty string when snapshots are canonically identical', () => {
            const patch = buildResourceUnifiedDiff({
                path: '/preset/openai/Default.json',
                beforeSnapshot: { existed: true, kind: 'json', value: { b: 1, a: 2 } },
                afterSnapshot: { existed: true, kind: 'json', value: { a: 2, b: 1 } },
            });

            expect(patch).toBe('');
        });

        test('renders additions and deletions across non-existent boundaries', () => {
            const addPatch = buildResourceUnifiedDiff({
                path: '/skills/user/global/demo/SKILL.md',
                beforeSnapshot: { existed: false, kind: 'text', value: null },
                afterSnapshot: { existed: true, kind: 'text', value: '# Demo\nBody\n' },
            });
            expect(addPatch).toContain('+# Demo');
            expect(addPatch).toContain('+Body');

            const deletePatch = buildResourceUnifiedDiff({
                path: '/skills/user/global/demo/SKILL.md',
                beforeSnapshot: { existed: true, kind: 'text', value: '# Demo\nBody\n' },
                afterSnapshot: { existed: false, kind: 'text', value: null },
            });
            expect(deletePatch).toContain('-# Demo');
            expect(deletePatch).toContain('-Body');
        });
    });

    describe('computeThreeWayRevert', () => {
        test('preserves all non-overlapping Session B edits (adjacent key, array prepend, distant prose line) while reverting all Session A edits', () => {
            const baseDescription = [
                'Line 1: intro',
                'Line 2: initial rule',
                'Line 3: shared context A',
                'Line 4: shared context B',
                'Line 5: shared context C',
                'Line 6: initial footer',
                'Line 7: end',
            ].join('\n');

            const t0 = {
                description: baseDescription,
                max_tokens: 1024,
                prompts: [
                    { identifier: 'main', content: 'Main prompt' },
                    { identifier: 'world', content: 'World prompt' },
                ],
                temperature: 0.7,
            };

            // Session A edits temperature, appends to prompts, and edits line 2 of description.
            const t1 = {
                description: baseDescription.replace('Line 2: initial rule', 'Line 2: Session A edit'),
                max_tokens: 1024,
                prompts: [
                    { identifier: 'main', content: 'Main prompt' },
                    { identifier: 'world', content: 'World prompt' },
                    { identifier: 'session_a_tail', content: 'Appended by Session A' },
                ],
                temperature: 0.95,
            };

            // Session B edits max_tokens, prepends to prompts, and edits line 6 of description.
            const tNow = {
                description: t1.description.replace('Line 6: initial footer', 'Line 6: Session B edit'),
                max_tokens: 4096,
                prompts: [
                    { identifier: 'session_b_head', content: 'Prepended by Session B' },
                    ...t1.prompts,
                ],
                temperature: 0.95,
            };

            const result = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: tNow },
                turnBeforeSnapshot: { existed: true, kind: 'json', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'json', value: t1 },
            });

            expect(result.status).toBe('write');
            expect(result.conflicts).toBeUndefined();
            expect(result.nextValue).toEqual({
                description: [
                    'Line 1: intro',
                    'Line 2: initial rule',
                    'Line 3: shared context A',
                    'Line 4: shared context B',
                    'Line 5: shared context C',
                    'Line 6: Session B edit',
                    'Line 7: end',
                ].join('\n'),
                max_tokens: 4096,
                prompts: [
                    { identifier: 'session_b_head', content: 'Prepended by Session B' },
                    { identifier: 'main', content: 'Main prompt' },
                    { identifier: 'world', content: 'World prompt' },
                ],
                temperature: 0.7,
            });
        });

        test('merges cleanly when Session A and Session B edit immediately adjacent keys in sorted canonical YAML', () => {
            const t0 = { max_tokens: 1024, temperature: 0.7 };
            const t1 = { max_tokens: 1024, temperature: 0.95 };
            const tNow = { max_tokens: 4096, temperature: 0.95 };

            const result = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: tNow },
                turnBeforeSnapshot: { existed: true, kind: 'json', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'json', value: t1 },
            });

            expect(result.status).toBe('write');
            expect(result.nextValue).toEqual({
                max_tokens: 4096,
                temperature: 0.7,
            });
        });

        test('returns conflict when Session B also modified temperature (same scalar key)', () => {
            const t0 = { max_tokens: 1024, temperature: 0.7 };
            const t1 = { max_tokens: 1024, temperature: 0.95 };
            const tNow = { max_tokens: 1024, temperature: 1.15 };

            const result = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: tNow },
                turnBeforeSnapshot: { existed: true, kind: 'json', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'json', value: t1 },
            });

            expect(result.status).toBe('conflict');
            expect(result.nextValue).toBeUndefined();
            expect(typeof result.reason).toBe('string');
            expect(result.reason.length).toBeGreaterThan(0);
            expect(Array.isArray(result.conflicts)).toBe(true);
            expect(result.conflicts.length).toBeGreaterThan(0);
            expect(result.conflicts[0]).toEqual(expect.objectContaining({
                line: expect.any(Number),
                current: expect.any(Array),
                expected: expect.any(Array),
                target: expect.any(Array),
            }));
        });

        test('returns conflict when Session B also modified line 2 of description', () => {
            const t0 = { description: 'Line 1\nLine 2 original\nLine 3\nLine 4' };
            const t1 = { description: 'Line 1\nLine 2 Session A\nLine 3\nLine 4' };
            const tNow = { description: 'Line 1\nLine 2 Session B\nLine 3\nLine 4' };

            const result = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: tNow },
                turnBeforeSnapshot: { existed: true, kind: 'json', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'json', value: t1 },
            });

            expect(result.status).toBe('conflict');
            expect(result.nextValue).toBeUndefined();
            expect(result.conflicts).toHaveLength(1);
            expect(result.conflicts[0].current.join('\n')).toContain('Line 2 Session B');
            expect(result.conflicts[0].expected.join('\n')).toContain('Line 2 Session A');
            expect(result.conflicts[0].target.join('\n')).toContain('Line 2 original');
        });

        test('handles create-by-turn revert: delete when untouched, noop when already deleted, conflict when modified', () => {
            const turnBeforeSnapshot = { existed: false, kind: 'json', value: null };
            const turnAfterSnapshot = { existed: true, kind: 'json', value: { uid: 1, content: 'created' } };

            expect(computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: { uid: 1, content: 'created' } },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            })).toEqual({ status: 'delete' });

            expect(computeThreeWayRevert({
                currentSnapshot: { existed: false, kind: 'json', value: null },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            })).toEqual(expect.objectContaining({ status: 'noop' }));

            const modified = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: { uid: 1, content: 'edited later' } },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            });
            expect(modified.status).toBe('conflict');
            expect(modified.reason).toMatch(/modified after creation/i);
        });

        test('handles delete-by-turn revert: recreate when absent, conflict when recreated afterward', () => {
            const original = { uid: 7, content: 'restored entry' };
            const turnBeforeSnapshot = { existed: true, kind: 'json', value: original };
            const turnAfterSnapshot = { existed: false, kind: 'json', value: null };

            expect(computeThreeWayRevert({
                currentSnapshot: { existed: false, kind: 'json', value: null },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            })).toEqual({
                status: 'write',
                nextValue: original,
            });

            const recreated = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: { uid: 7, content: 'new entry' } },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            });
            expect(recreated.status).toBe('conflict');
            expect(recreated.reason).toMatch(/recreated afterward/i);
        });

        test('handles modify-by-turn when deleted afterward (conflict) or already equal to pre-turn state (noop)', () => {
            const turnBeforeSnapshot = { existed: true, kind: 'json', value: { a: 1 } };
            const turnAfterSnapshot = { existed: true, kind: 'json', value: { a: 2 } };

            const deletedLater = computeThreeWayRevert({
                currentSnapshot: { existed: false, kind: 'json', value: null },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            });
            expect(deletedLater.status).toBe('conflict');
            expect(deletedLater.reason).toMatch(/deleted afterward/i);

            const alreadyReverted = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'json', value: { a: 1 } },
                turnBeforeSnapshot,
                turnAfterSnapshot,
            });
            expect(alreadyReverted.status).toBe('noop');
        });

        test('merges non-overlapping text edits and flags overlapping text edits', () => {
            const t0 = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7';
            const t1 = 'line 1\nline 2 A\nline 3\nline 4\nline 5\nline 6\nline 7';
            const tNowClean = 'line 1\nline 2 A\nline 3\nline 4\nline 5\nline 6 B\nline 7';
            const tNowConflict = 'line 1\nline 2 B\nline 3\nline 4\nline 5\nline 6\nline 7';

            const clean = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'text', value: tNowClean },
                turnBeforeSnapshot: { existed: true, kind: 'text', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'text', value: t1 },
            });
            expect(clean).toEqual({
                status: 'write',
                nextValue: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6 B\nline 7',
            });

            const conflict = computeThreeWayRevert({
                currentSnapshot: { existed: true, kind: 'text', value: tNowConflict },
                turnBeforeSnapshot: { existed: true, kind: 'text', value: t0 },
                turnAfterSnapshot: { existed: true, kind: 'text', value: t1 },
            });
            expect(conflict.status).toBe('conflict');
            expect(conflict.conflicts).toHaveLength(1);
            expect(conflict.conflicts[0]).toEqual({
                line: 2,
                current: ['line 2 B'],
                expected: ['line 2 A'],
                target: ['line 2'],
            });
        });
    });
});
