import { describe, test, expect } from '@jest/globals';
import { validateReplacePaths, applyReplacePaths, toStoredV2Character, applyCharacterMergeUpdate } from '../src/characters/transforms.js';
import { TavernCardValidator } from '../src/validator/TavernCardValidator.js';
import { deepMerge } from '../src/util.js';

describe('validateReplacePaths', () => {
    test('accepts an empty array', () => {
        expect(validateReplacePaths([])).toEqual({ ok: true, paths: [] });
    });

    test('accepts undefined / non-array as no-op', () => {
        expect(validateReplacePaths(undefined)).toEqual({ ok: true, paths: [] });
        expect(validateReplacePaths(null)).toEqual({ ok: true, paths: [] });
        expect(validateReplacePaths('data.extensions.foo')).toEqual({ ok: true, paths: [] });
    });

    test('accepts a single valid extension key path', () => {
        expect(validateReplacePaths(['data.extensions.foo'])).toEqual({
            ok: true,
            paths: ['data.extensions.foo'],
        });
    });

    test('accepts a nested extension key path', () => {
        expect(validateReplacePaths(['data.extensions.foo.bar'])).toEqual({
            ok: true,
            paths: ['data.extensions.foo.bar'],
        });
    });

    test('rejects a non-extension root path', () => {
        const result = validateReplacePaths(['data.name']);
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/data\.extensions\./);
    });

    test('rejects the bare data.extensions prefix with no trailing segment', () => {
        const result = validateReplacePaths(['data.extensions']);
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/segment/i);
    });

    test('rejects data.extensions. with empty trailing segment', () => {
        const result = validateReplacePaths(['data.extensions.']);
        expect(result.ok).toBe(false);
    });

    test('rejects non-string entries', () => {
        const result = validateReplacePaths(['data.extensions.foo', 42]);
        expect(result.ok).toBe(false);
    });

    test('rejects paths attempting to escape via traversal', () => {
        // Even though _.set would create literal keys, a path like
        // 'data.extensions..foo' is nonsense and must not be accepted.
        const result = validateReplacePaths(['data.extensions..foo']);
        expect(result.ok).toBe(false);
    });

    test('rejects prototype-chain path segments', () => {
        for (const badPath of [
            'data.extensions.hasOwnProperty.call',
            'data.extensions.__proto__.polluted',
            'data.extensions.constructor.prototype.polluted',
            'data.extensions.prototype',
            'data.extensions.toString.call',
            'data.extensions.valueOf.call',
            'data.extensions.isPrototypeOf.call',
            'data.extensions.__defineGetter__.call',
        ]) {
            const result = validateReplacePaths([badPath]);
            expect(result.ok).toBe(false);
        }
    });
});

describe('applyReplacePaths', () => {
    test('replaces a top-level extension key wholesale (drops stale siblings)', () => {
        const character = {
            data: { extensions: { my_plugin: { a: 1, b: 2, c: 3 } } },
        };
        const update = {
            data: { extensions: { my_plugin: { a: 9 } } },
        };
        applyReplacePaths(character, update, ['data.extensions.my_plugin']);
        expect(character.data.extensions.my_plugin).toEqual({ a: 9 });
        // path was lifted out of the update payload so subsequent deepMerge
        // does not re-introduce the stale siblings
        expect(update.data.extensions.my_plugin).toBeUndefined();
    });

    test('UNSET sentinel deletes the targeted key', () => {
        const character = {
            data: { extensions: { my_plugin: { a: 1 } }, name: 'X' },
        };
        const update = {
            data: { extensions: { my_plugin: '__@@UNSET@@__' } },
        };
        applyReplacePaths(character, update, ['data.extensions.my_plugin']);
        expect(character.data.extensions).not.toHaveProperty('my_plugin');
        expect(character.data.name).toBe('X');
        expect(update.data.extensions.my_plugin).toBeUndefined();
    });

    test('replacing an absent key is equivalent to setting it for the first time', () => {
        const character = { data: { extensions: {} } };
        const update = {
            data: { extensions: { newcomer: { level: 5 } } },
        };
        applyReplacePaths(character, update, ['data.extensions.newcomer']);
        expect(character.data.extensions.newcomer).toEqual({ level: 5 });
    });

    test('does not touch sibling extension keys', () => {
        const character = {
            data: { extensions: { kept: { z: 1 }, target: { old: true } } },
        };
        const update = {
            data: { extensions: { target: { fresh: true } } },
        };
        applyReplacePaths(character, update, ['data.extensions.target']);
        expect(character.data.extensions.kept).toEqual({ z: 1 });
        expect(character.data.extensions.target).toEqual({ fresh: true });
    });

    test('skips paths whose value is absent from the update payload', () => {
        const character = {
            data: { extensions: { keep_me: { v: 1 } } },
        };
        const update = { data: { extensions: {} } };
        applyReplacePaths(character, update, ['data.extensions.keep_me']);
        // The update did not specify keep_me, so the path is a no-op:
        // existing on-disk value is preserved.
        expect(character.data.extensions.keep_me).toEqual({ v: 1 });
    });

    test('handles nested extension paths (e.g. data.extensions.foo.bar)', () => {
        const character = {
            data: { extensions: { foo: { bar: { old: 1 }, keep: 2 } } },
        };
        const update = {
            data: { extensions: { foo: { bar: { fresh: 1 } } } },
        };
        applyReplacePaths(character, update, ['data.extensions.foo.bar']);
        // The nested replace replaces bar wholesale but leaves the sibling
        // `keep` under foo untouched, because the lift removed only `bar`
        // from the update payload — `foo.keep` was never in the update.
        expect(character.data.extensions.foo).toEqual({ bar: { fresh: 1 }, keep: 2 });
        expect(update.data.extensions.foo.bar).toBeUndefined();
    });

    test('strips nested UNSET sentinels inside replaced objects and arrays', () => {
        const character = {
            data: { extensions: { foo: { old: true } } },
        };
        const update = {
            data: {
                extensions: {
                    foo: {
                        keep: 1,
                        drop: '__@@UNSET@@__',
                        nested: { ok: true, stale: '__@@UNSET@@__' },
                        rules: [{ id: 'r1', legacy: '__@@UNSET@@__' }],
                    },
                    scripts: [{ id: 's1', legacy: '__@@UNSET@@__' }],
                },
            },
        };
        applyReplacePaths(character, update, ['data.extensions.foo', 'data.extensions.scripts']);
        expect(character.data.extensions.foo).toEqual({
            keep: 1,
            nested: { ok: true },
            rules: [{ id: 'r1' }],
        });
        expect(character.data.extensions.scripts).toEqual([{ id: 's1' }]);
    });

    test('rejects prototype-chain and array-inherited paths without mutating builtins', () => {
        const origHasOwnCall = Object.prototype.hasOwnProperty.call;
        const origPushCall = Array.prototype.push.call;
        try {
            const character = { data: { extensions: { list: [1] } } };
            const update = JSON.parse('{"data":{"extensions":{"hasOwnProperty":{"call":"pwn"},"list":{"push":{"call":"pwn"}}}}}');

            expect(() => applyReplacePaths(character, update, ['data.extensions.hasOwnProperty.call'])).toThrow();
            expect(() => applyReplacePaths(character, update, ['data.extensions.list.push.call'])).toThrow();
            expect(Object.prototype.hasOwnProperty.call).toBe(origHasOwnCall);
            expect(Array.prototype.push.call).toBe(origPushCall);
        } finally {
            Object.prototype.hasOwnProperty.call = origHasOwnCall;
            Array.prototype.push.call = origPushCall;
        }
    });
});

describe('toStoredV2Character legacy root extensions', () => {
    test('data.extensions wins over a conflicting root extensions copy', () => {
        const character = {
            spec: 'chara_card_v2',
            extensions: { talkativeness: 0.1, plugin: { mode: 'stale', rootOnly: 1 } },
            data: { name: 'A', extensions: { talkativeness: 0.9, plugin: { mode: 'fresh' } } },
        };
        const stored = toStoredV2Character(character);
        expect(stored.data.extensions.talkativeness).toBe(0.9);
        expect(stored.data.extensions.plugin).toEqual({ mode: 'fresh' });
        expect(stored.extensions).toBeUndefined();
    });

    test('keys present only in the root extensions copy are preserved', () => {
        const character = {
            spec: 'chara_card_v2',
            extensions: { legacy_plugin: { a: 1 } },
            data: { name: 'A', extensions: { other: true } },
        };
        const stored = toStoredV2Character(character);
        expect(stored.data.extensions).toEqual({ legacy_plugin: { a: 1 }, other: true });
    });

    test('a merge-attributes update on a card with both copies keeps the new value', () => {
        const stored = {
            spec: 'chara_card_v2',
            extensions: { orchestrator: { activePresetIds: { single: 'old' } } },
            data: { name: 'A', extensions: { orchestrator: { activePresetIds: { single: 'old' } } } },
        };
        const update = { data: { extensions: { orchestrator: { activePresetIds: { single: 'new' } } } } };
        const written = toStoredV2Character(deepMerge(stored, update));
        expect(written.data.extensions.orchestrator.activePresetIds.single).toBe('new');
        expect(written.extensions).toBeUndefined();
    });
});

describe('applyCharacterMergeUpdate on a card with a legacy root extensions copy', () => {
    const makeStored = () => {
        const orchestrator = {
            presetLibraries: { loop: { reef_watch: { name: 'Reef Watch' }, tide_log: { name: 'Tide Log' } } },
            activePresetIds: { loop: 'reef_watch' },
        };
        return {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            name: 'A',
            extensions: structuredClone({ orchestrator, legacy_plugin: { a: 1 } }),
            data: { name: 'A', extensions: structuredClone({ orchestrator }) },
        };
    };

    test('a replaced extension key that removes a sub-key keeps it removed', () => {
        const update = {
            data: {
                extensions: {
                    orchestrator: {
                        presetLibraries: { loop: { tide_log: { name: 'Tide Log' } } },
                        activePresetIds: { loop: 'tide_log' },
                    },
                },
            },
        };
        const merged = applyCharacterMergeUpdate(makeStored(), update, ['data.extensions.orchestrator']);
        const written = toStoredV2Character(merged);
        expect(Object.keys(written.data.extensions.orchestrator.presetLibraries.loop)).toEqual(['tide_log']);
        expect(written.data.extensions.orchestrator.activePresetIds.loop).toBe('tide_log');
        expect(written.data.extensions.legacy_plugin).toEqual({ a: 1 });
        expect(written.extensions).toBeUndefined();
    });

    test('an unset sentinel inside a merged extension key keeps the sub-key removed', () => {
        const update = {
            data: { extensions: { orchestrator: { presetLibraries: { loop: { reef_watch: '__@@UNSET@@__' } } } } },
        };
        const merged = applyCharacterMergeUpdate(makeStored(), update, []);
        const written = toStoredV2Character(merged);
        expect(Object.keys(written.data.extensions.orchestrator.presetLibraries.loop)).toEqual(['tide_log']);
    });

    test('an unset replace of a key present in the root copy keeps the key removed', () => {
        const update = { data: { extensions: { legacy_plugin: '__@@UNSET@@__' } } };
        const merged = applyCharacterMergeUpdate(makeStored(), update, ['data.extensions.legacy_plugin']);
        const written = toStoredV2Character(merged);
        expect(written.data.extensions).not.toHaveProperty('legacy_plugin');
    });

    test('a card without a root copy merges as before', () => {
        const stored = makeStored();
        delete stored.extensions;
        const update = { data: { extensions: { orchestrator: { activePresetIds: { loop: 'tide_log' } } } } };
        const merged = applyCharacterMergeUpdate(stored, update, []);
        expect(merged.data.extensions.orchestrator.activePresetIds.loop).toBe('tide_log');
        expect(Object.keys(merged.data.extensions.orchestrator.presetLibraries.loop)).toEqual(['reef_watch', 'tide_log']);
    });

    test('merging data.character_book without extensions on a V2-only card passes TavernCardValidator', () => {
        const v2Only = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Aria',
                description: 'Desc',
                personality: '',
                scenario: '',
                first_mes: 'Hello',
                mes_example: '',
                creator_notes: '',
                system_prompt: '',
                post_history_instructions: '',
                alternate_greetings: [],
                tags: [],
                creator: '',
                character_version: '',
                extensions: {},
            },
        };

        const merged = applyCharacterMergeUpdate(v2Only, {
            data: {
                character_book: {
                    name: 'Embedded Book',
                    entries: [{ id: 1, keys: ['beacon'], content: 'Harbor', enabled: true }],
                },
            },
        }, []);

        const validator = new TavernCardValidator(merged);
        expect(validator.validate()).toBe(2);
        expect(merged.data.character_book).toEqual({
            name: 'Embedded Book',
            entries: [{ id: 1, keys: ['beacon'], content: 'Harbor', enabled: true }],
            extensions: {},
        });

        const invalidMerged = applyCharacterMergeUpdate(v2Only, {
            data: { name: '__@@UNSET@@__' },
        }, []);
        expect(new TavernCardValidator(invalidMerged).validate()).toBe(false);
    });
});
