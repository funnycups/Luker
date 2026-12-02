/**
 * Scoped regex persistence, record isolation, target ownership, and serialized cleanup contracts.
 */

import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import { createRegexEngine } from '../../public/scripts/extensions/regex/engine-core.js';

function makeScript(id, name, extra = {}) {
    return {
        id,
        scriptName: name,
        findRegex: '/lantern/g',
        replaceString: 'beacon',
        trimStrings: [],
        placement: [1],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        pluginLanes: [],
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
        ...extra,
    };
}

function flushMicrotasks() {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('regex engine scoped save outcomes and isolation', () => {
    let characters;
    let extensionSettings;
    let presetManager;
    let writeExtensionFieldImpl;
    let saveSettingsDebouncedMock;
    let engine;

    beforeEach(() => {
        saveSettingsDebouncedMock = jest.fn();
        globalThis.toastr = {
            error: jest.fn(),
            warning: jest.fn(),
            success: jest.fn(),
            info: jest.fn(),
        };
        characters = [
            {
                avatar: 'watchpost-a.png',
                data: {
                    extensions: {
                        regex_scripts: [makeScript('script-a', 'Beacon A')],
                        retained: { sibling: 'keep-a' },
                    },
                },
            },
            {
                avatar: 'watchpost-b.png',
                data: {
                    extensions: {
                        regex_scripts: [makeScript('script-b', 'Beacon B')],
                        retained: { sibling: 'keep-b' },
                    },
                },
            },
        ];
        extensionSettings = {
            disabledExtensions: [],
            regex: [makeScript('global-1', 'Global Rule')],
            character_allowed_regex: ['watchpost-a.png'],
            preset_allowed_regex: {},
        };
        const presetRegexScripts = [makeScript('preset-1', 'Preset Rule')];
        presetManager = {
            apiId: 'openai',
            getSelectedPresetName: () => 'DefaultPreset',
            readPresetExtensionField: ({ path } = {}) => (path === 'regex_scripts' ? presetRegexScripts : null),
            writePresetExtensionField: jest.fn(async ({ value }) => {
                presetRegexScripts.splice(0, presetRegexScripts.length, ...structuredClone(value));
            }),
            _scripts: presetRegexScripts,
        };
        extensionSettings.preset_allowed_regex = { openai: ['DefaultPreset'] };
        writeExtensionFieldImpl = async (characterId, key, value) => {
            const character = characters[characterId];
            if (!character) return false;
            const resolved = typeof value === 'function'
                ? await value(structuredClone(character.data.extensions[key]))
                : structuredClone(value);
            character.data.extensions[key] = resolved;
            return true;
        };

        engine = createRegexEngine({
            getCharacters: () => characters,
            getThisChid: () => 0,
            getExtensionSettings: () => extensionSettings,
            saveSettingsDebounced: (...args) => saveSettingsDebouncedMock(...args),
            substituteParams: (s) => s,
            substituteParamsExtended: (s) => s,
            writeExtensionField: (...args) => writeExtensionFieldImpl(...args),
            getPresetManager: () => presetManager,
            regexFromString: (input) => {
                if (typeof input !== 'string') return null;
                const m = input.match(/\/(.+)\/([gimsuy]*)/s);
                return m ? new RegExp(m[1], m[2]) : new RegExp(input);
            },
            isRegexScriptPaused: () => false,
            recordRegexExecution: () => {},
            resetRegexScriptState: () => {},
        });
    });

    test('getScriptsByType preserves backing array and entry identity by default when all entries are valid', () => {
        const globalRef = extensionSettings.regex;
        const scopedRef = characters[0].data.extensions.regex_scripts;
        const presetRef = presetManager._scripts;

        const globalScripts = engine.getScriptsByType(engine.SCRIPT_TYPES.GLOBAL);
        expect(globalScripts).toBe(globalRef);
        expect(globalScripts[0]).toBe(globalRef[0]);

        const scopedScripts = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { allowedOnly: true });
        expect(scopedScripts).toBe(scopedRef);
        expect(scopedScripts[0]).toBe(scopedRef[0]);

        const presetScripts = engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { allowedOnly: true });
        expect(presetScripts).toBe(presetRef);
        expect(presetScripts[0]).toBe(presetRef[0]);

        // Empty valid backing array also preserves identity when allowed, and differs when disallowed
        presetRef.length = 0;
        expect(engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { allowedOnly: true })).toBe(presetRef);
        extensionSettings.preset_allowed_regex = {};
        const disallowedPreset = engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { allowedOnly: true });
        expect(disallowedPreset).toEqual([]);
        expect(disallowedPreset).not.toBe(presetRef);
    });

    test('getScriptsByType returns isolated deep clones when clone: true is requested', () => {
        const scopedRef = characters[0].data.extensions.regex_scripts;
        const globalRef = extensionSettings.regex;
        const presetRef = presetManager._scripts;

        const scopedClone = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { clone: true });
        expect(scopedClone).not.toBe(scopedRef);
        expect(scopedClone[0]).not.toBe(scopedRef[0]);
        scopedClone[0].disabled = true;
        scopedClone[0].scriptName = 'Mutated Locally';
        scopedClone.push(makeScript('script-unpersisted', 'Unpersisted'));

        expect(scopedRef).toHaveLength(1);
        expect(scopedRef[0].disabled).toBe(false);
        expect(scopedRef[0].scriptName).toBe('Beacon A');

        const globalClone = engine.getScriptsByType(engine.SCRIPT_TYPES.GLOBAL, { clone: true });
        expect(globalClone).not.toBe(globalRef);
        expect(globalClone[0]).not.toBe(globalRef[0]);

        const presetClone = engine.getScriptsByType(engine.SCRIPT_TYPES.PRESET, { clone: true });
        expect(presetClone).not.toBe(presetRef);
        expect(presetClone[0]).not.toBe(presetRef[0]);
    });

    test('saveScriptsByType throws when writeExtensionField returns false for scoped scripts', async () => {
        writeExtensionFieldImpl = async () => false;

        await expect(
            engine.saveScriptsByType([makeScript('script-a', 'Updated A')], engine.SCRIPT_TYPES.SCOPED),
        ).rejects.toThrow(/scoped/i);

        expect(characters[0].data.extensions.regex_scripts[0].scriptName).toBe('Beacon A');
    });

    test('saveScriptsByType throws when writeExtensionField rejects with transport failure', async () => {
        writeExtensionFieldImpl = async () => {
            throw new TypeError('Failed to fetch');
        };

        await expect(
            engine.saveScriptsByType([makeScript('script-a', 'Updated A')], engine.SCRIPT_TYPES.SCOPED),
        ).rejects.toThrow('Failed to fetch');

        expect(characters[0].data.extensions.regex_scripts[0].scriptName).toBe('Beacon A');
    });

    test('saveScriptsByType never mutates live global or preset records when persistence fails', async () => {
        const originalGlobalArray = extensionSettings.regex;
        const originalGlobalScript = originalGlobalArray[0];

        await expect(
            engine.saveScriptsByType(
                [makeScript('global-1', 'Updated Global')],
                engine.SCRIPT_TYPES.GLOBAL,
                { persistGlobal: async () => ({ ok: false, status: 'error', error: 'disk full' }) },
            ),
        ).rejects.toThrow('disk full');

        expect(extensionSettings.regex).toBe(originalGlobalArray);
        expect(extensionSettings.regex[0]).toBe(originalGlobalScript);
        expect(extensionSettings.regex[0].scriptName).toBe('Global Rule');

        presetManager.writePresetExtensionField = jest.fn(async () => {
            throw new Error('preset write failed');
        });
        const originalPresetScript = presetManager._scripts[0];

        await expect(
            engine.saveScriptsByType(
                [makeScript('preset-1', 'Updated Preset')],
                engine.SCRIPT_TYPES.PRESET,
            ),
        ).rejects.toThrow('preset write failed');

        expect(presetManager._scripts[0]).toBe(originalPresetScript);
        expect(presetManager._scripts[0].scriptName).toBe('Preset Rule');
    });

    test('saveScriptsByType respects captured scoped target even when characters reindex before persistence', async () => {
        const capturedTarget = engine.captureRegexTarget(engine.SCRIPT_TYPES.SCOPED);
        const calls = [];
        writeExtensionFieldImpl = async (characterId, key, value) => {
            calls.push({ characterId, key, value: structuredClone(value) });
            characters[characterId].data.extensions[key] = structuredClone(value);
            return true;
        };

        // Reindex: move character B to slot 0 (this_chid) and original character A to slot 1.
        const [charA, charB] = characters;
        characters.splice(0, characters.length, charB, charA);
        await engine.saveScriptsByType([makeScript('script-a', 'Saved on A')], engine.SCRIPT_TYPES.SCOPED, { target: capturedTarget });

        expect(calls).toHaveLength(1);
        expect(calls[0].characterId).toBe(1);
        expect(charA.data.extensions.regex_scripts[0].scriptName).toBe('Saved on A');
        expect(charB.data.extensions.regex_scripts[0].scriptName).toBe('Beacon B');
    });

    test('getScriptsByType skips invalid persisted entries read-only without mutating the backing store and invokes onInvalid', async () => {
        const validEntry = makeScript('script-a', 'Beacon A');
        const backingArray = [validEntry, null];
        characters[0].data.extensions.regex_scripts = backingArray;
        const writeSpy = jest.fn(async () => true);
        const onInvalid = jest.fn();
        writeExtensionFieldImpl = writeSpy;

        const visible = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { onInvalid });
        expect(visible).not.toBe(backingArray);
        expect(visible).toHaveLength(1);
        expect(visible[0]).toBe(validEntry);
        expect(onInvalid).toHaveBeenCalledWith([{ index: 1, type: 'null' }]);

        const clonedVisible = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { clone: true, onInvalid });
        expect(clonedVisible).toHaveLength(1);
        expect(clonedVisible[0]).not.toBe(validEntry);
        expect(clonedVisible[0].id).toBe('script-a');

        await flushMicrotasks();

        expect(writeSpy).not.toHaveBeenCalled();
        expect(characters[0].data.extensions.regex_scripts).toBe(backingArray);
        expect(characters[0].data.extensions.regex_scripts).toHaveLength(2);
        expect(characters[0].data.extensions.regex_scripts[1]).toBeNull();
    });

    test('explicit saveScriptsByType drops invalid entries and persists the new sibling cleanly', async () => {
        characters[0].data.extensions.regex_scripts = [makeScript('script-a', 'Beacon A'), null];
        let persistCount = 0;
        writeExtensionFieldImpl = async (characterId, key, value) => {
            persistCount += 1;
            characters[characterId].data.extensions[key] = structuredClone(value);
            return true;
        };

        const initialVisible = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED);
        expect(initialVisible.map(s => s.id)).toEqual(['script-a']);

        const newSibling = makeScript('script-sibling', 'Lantern Sibling');
        await engine.saveScriptsByType([...initialVisible, newSibling], engine.SCRIPT_TYPES.SCOPED);
        await flushMicrotasks();

        expect(persistCount).toBe(1);
        expect(characters[0].data.extensions.regex_scripts.map(s => s.id)).toEqual(['script-a', 'script-sibling']);
    });

    test('getRegexedString runs zero-clone hot-path reads without replacing live script references', () => {
        const liveRef = characters[0].data.extensions.regex_scripts[0];
        const replaced = engine.getRegexedString('a lantern glows', 1);
        expect(replaced).toBe('a beacon glows');
        expect(characters[0].data.extensions.regex_scripts[0]).toBe(liveRef);
    });

    test('captured scoped target resolves by avatar when character object is replaced in place', async () => {
        const capturedTarget = engine.captureRegexTarget(engine.SCRIPT_TYPES.SCOPED);
        const freshCharA = {
            avatar: 'watchpost-a.png',
            data: {
                extensions: {
                    regex_scripts: [makeScript('script-a-reloaded', 'Reloaded A')],
                },
            },
        };
        characters[0] = freshCharA;

        const read = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { target: capturedTarget });
        expect(read).toBe(freshCharA.data.extensions.regex_scripts);
        expect(read.map(s => s.id)).toEqual(['script-a-reloaded']);

        const result = await engine.updateScopedRegexScripts(
            current => [...current, makeScript('script-a-added', 'Added After Reload')],
            capturedTarget,
        );
        expect(result.changed).toBe(true);
        expect(result.characterId).toBe(0);
        expect(result.character).toBe(freshCharA);
        expect(freshCharA.data.extensions.regex_scripts.map(s => s.id)).toEqual(['script-a-reloaded', 'script-a-added']);
    });

    test('captured scoped target resolves by avatar when character objects are replaced and reindexed', async () => {
        const capturedTarget = engine.captureRegexTarget(engine.SCRIPT_TYPES.SCOPED);
        const freshCharB = {
            avatar: 'watchpost-b.png',
            data: {
                extensions: {
                    regex_scripts: [makeScript('script-b-fresh', 'Fresh B')],
                },
            },
        };
        const freshCharA = {
            avatar: 'watchpost-a.png',
            data: {
                extensions: {
                    regex_scripts: [makeScript('script-a-fresh', 'Fresh A')],
                },
            },
        };
        characters.splice(0, characters.length, freshCharB, freshCharA);

        const read = engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { target: capturedTarget });
        expect(read).toBe(freshCharA.data.extensions.regex_scripts);

        await engine.saveScriptsByType(
            [makeScript('script-a-saved', 'Saved After Reindex')],
            engine.SCRIPT_TYPES.SCOPED,
            { target: capturedTarget },
        );
        expect(freshCharA.data.extensions.regex_scripts.map(s => s.id)).toEqual(['script-a-saved']);
        expect(freshCharB.data.extensions.regex_scripts.map(s => s.id)).toEqual(['script-b-fresh']);
    });

    test('captured scoped target returns empty/unavailable when the character is deleted or has empty avatar', async () => {
        const capturedTarget = engine.captureRegexTarget(engine.SCRIPT_TYPES.SCOPED);
        const [, charB] = characters;
        characters.splice(0, characters.length, charB);

        expect(engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { target: capturedTarget })).toEqual([]);
        await expect(
            engine.saveScriptsByType([makeScript('script-a-lost', 'Lost')], engine.SCRIPT_TYPES.SCOPED, { target: capturedTarget }),
        ).rejects.toThrow(/unavailable/i);
        await expect(
            engine.updateScopedRegexScripts(current => current, capturedTarget),
        ).rejects.toThrow(/unavailable/i);
        expect(charB.data.extensions.regex_scripts.map(s => s.id)).toEqual(['script-b']);

        // Stale target with empty avatar must never match whatever currently sits at preferredId
        const emptyAvatarTarget = {
            scriptType: engine.SCRIPT_TYPES.SCOPED,
            characterId: 0,
            character: { avatar: '' },
            avatar: '',
        };
        expect(engine.getScriptsByType(engine.SCRIPT_TYPES.SCOPED, { target: emptyAvatarTarget })).toEqual([]);
    });
});
