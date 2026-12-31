// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import yaml from 'yaml';
import { installBrowserModuleContext } from '../../util/browser-module-context.js';

let guardEnv;
let browserEnv;

beforeAll(async () => {
    guardEnv = installBrowserModuleContext({});
    await import('./_mocks/luker-zh.js');
    const zhCtx = globalThis.Luker.getContext();
    browserEnv = installBrowserModuleContext({
        ...zhCtx,
        lib: { yaml },
    });
});

afterAll(() => {
    browserEnv?.restore();
    guardEnv?.restore();
});

describe('lens/edit', () => {
    let canHold;
    let getField;
    let setField;
    let diffProfiles;
    let applyChanges;
    let mergeChanges;
    let sanitizePresetMap;
    let mergePresetMaps;

    beforeAll(async () => {
        ({
            canHold,
            getField,
            setField,
            diffProfiles,
            applyChanges,
            mergeChanges,
        } = await import('../../../public/scripts/extensions/orchestrator/lens/model/edit.js'));
        ({
            sanitizePresetMap,
            mergePresetMaps,
        } = await import('../../../public/scripts/extensions/orchestrator/editable-spec.js'));
    });

    describe('orchestrator/lens/model/edit.js', () => {
        test('canHold returns true for tools and skills on spec string shorthand nodes', () => {
            const profile = {
                spec: {
                    stages: [
                        { id: 'distill', mode: 'serial', nodes: ['distiller'] },
                    ],
                },
                presets: {
                    distiller: { systemPrompt: 'sys', userPromptTemplate: 'task', apiPresetName: '', promptPresetName: '' },
                },
            };

            expect(canHold('spec', profile, 'distiller', 'tools')).toBe(true);
            expect(canHold('spec', profile, 'distiller', 'skills')).toBe(true);
            expect(canHold('spec', profile, 'nonexistent', 'tools')).toBe(false);
        });

        test('setField upgrades spec string node to object when setting tools/skills, and mergeChanges preserves it', () => {
            const base = {
                spec: {
                    stages: [
                        { id: 'distill', mode: 'serial', nodes: ['distiller'] },
                    ],
                },
                presets: {
                    distiller: { systemPrompt: 'sys', userPromptTemplate: 'task', apiPresetName: '', promptPresetName: '' },
                },
            };

            const toolsJson = JSON.stringify({ chat: { search: true } });
            const next = setField('spec', base, 'distiller', 'tools', toolsJson);
            expect(typeof next.spec.stages[0].nodes[0]).toBe('object');
            expect(next.spec.stages[0].nodes[0].tools).toEqual({ chat: { search: true } });
            expect(getField('spec', next, 'distiller', 'tools')).not.toBe('');

            const changes = diffProfiles('spec', base, next);
            const merged = mergeChanges('spec', base, changes);
            expect(merged.missing).toEqual([]);
            expect(merged.conflicts).toEqual([]);
            expect(applyChanges('spec', base, changes).spec.stages[0].nodes[0].tools).toEqual({ chat: { search: true } });
        });
    });

    describe('editable-spec sanitizePresetMap prototype pollution guard', () => {
        test('strips __proto__, constructor, and prototype keys on import', () => {
            const malicious = JSON.parse('{"__proto__":{"systemPrompt":"pwned"},"constructor":{"systemPrompt":"pwned2"},"prototype":{"systemPrompt":"pwned3"},"legit":{"systemPrompt":"ok"}}');
            const clean = sanitizePresetMap(malicious);

            expect(Object.keys(clean)).toEqual(['legit']);
            expect(Object.getPrototypeOf(clean)).toBe(Object.prototype);
            expect(({}).systemPrompt).toBeUndefined();

            const merged = mergePresetMaps({ base: { systemPrompt: 'b' } }, malicious);
            expect(Object.keys(merged).sort()).toEqual(['base', 'legit']);
            expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
        });
    });
});

describe('spec-profile-rollback', () => {
    let sanitizePresetMap;
    beforeAll(async () => {
        ({ sanitizePresetMap } = await import('../../../public/scripts/extensions/orchestrator/editable-spec.js'));
    });
    // Pure normalization contract. Application approve/rollback is exercised by
    // iterstudio/98 against the real mounted target and persisted card/settings.

    test('normalizing an already-normalized preset map is lossless', () => {
        const once = sanitizePresetMap({
            distiller: { systemPrompt: 'Distill the scene.', userPromptTemplate: 'Chat:\n{{recent_chat}}' },
            critic: { systemPrompt: 'Audit the draft.', userPromptTemplate: 'Draft:\n{{previous_outputs}}' },
            planner: {
                systemPrompt: 'Plan.', userPromptTemplate: 'Go.', apiPresetName: 'conn-a', promptPresetName: 'prompt-b',
                tools: { lorebook: true }, skills: { visible: ['+', 'x'], deny: ['y'] },
            },
        });
        expect(sanitizePresetMap(once)).toEqual(once);
    });
});
