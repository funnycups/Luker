// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeAll, beforeEach, describe, expect, test } from '@jest/globals';

let currentSkillsList = async () => [];
globalThis.Luker = {
    getContext: () => ({
        skills: {
            list: async (...args) => currentSkillsList(...args),
        },
        translate: (s) => String(s ?? ''),
        addLocaleData: () => {},
    }),
};

describe('skill-resolution-scope-precedence', () => {
    // Case #73 — Skill resolution: 3-scope precedence (ported from e2e).
    //
    // Spec:
    //   - Same skill name at preset / character / global scopes.
    //   - The resolver merges them with last-wins semantics: global → preset →
    //     character. The character-scope entry wins.
    //
    // Source-of-truth check: see skill-resolution.js's resolveAgentVisibleSkills
    // (lines 117-140): the merge order is global, then preset (if presetName),
    // then character (if characterFile). Later entries supersede earlier ones
    // by virtue of overwriting the same Map key.
    //
    // We stub `Luker.getContext()` BEFORE the production module is imported so
    // the module-load-time `skillsApi = Luker.getContext().skills` binding
    // captures our controlled `list` function. The shared `mutableSkillsList`
    // closure lets each test rewrite the inventory before invoking the
    // resolver — the resolver caches the inventory for ~5s, so each test
    // also invalidates the cache first.


    let resolveAgentVisibleSkills;
    let invalidateSkillInventory;

    beforeAll(async () => {
        const mod = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js');
        resolveAgentVisibleSkills = mod.resolveAgentVisibleSkills;
        invalidateSkillInventory = mod.invalidateSkillInventory;
    });

    beforeEach(() => {
        invalidateSkillInventory();
        currentSkillsList = async () => [];
    });

    describe('#73 — Skill resolution: 4-scope precedence', () => {
        test('character > preset > global; resolver merges and the highest-precedence entry wins per name', async () => {
            // Stub the skillsApi inventory: three entries with the same name
            // at three different scopes. resolveAgentVisibleSkills should pick
            // the character-scope one for `reef-rotation`, the preset-scope
            // one for `lantern-protocol` (no character override), and the
            // global one for `salt-mark-history` (no preset / character).
            currentSkillsList = async () => ([
                // `reef-rotation` exists in all three scopes; character wins.
                {
                    name: 'reef-rotation',
                    description: 'GLOBAL: stale rotation cycle.',
                    scope: { kind: 'global' },
                },
                {
                    name: 'reef-rotation',
                    description: 'PRESET: rp4 preset rotation cycle.',
                    scope: { kind: 'preset', name: 'rp4' },
                },
                {
                    name: 'reef-rotation',
                    description: 'CHARACTER: ash-the-cartographer rotation cycle (most recent).',
                    scope: { kind: 'character', characterFile: 'ash.png' },
                },
                // `lantern-protocol` exists at global + preset only; preset wins.
                {
                    name: 'lantern-protocol',
                    description: 'GLOBAL: generic lantern protocol.',
                    scope: { kind: 'global' },
                },
                {
                    name: 'lantern-protocol',
                    description: 'PRESET: rp4-tuned lantern protocol.',
                    scope: { kind: 'preset', name: 'rp4' },
                },
                // `salt-mark-history` global only.
                {
                    name: 'salt-mark-history',
                    description: 'GLOBAL: salt-mark drifter history.',
                    scope: { kind: 'global' },
                },
            ]);

            const visible = await resolveAgentVisibleSkills({
                modeProfile: { skills: { visible: ['*'], deny: [] } },
                agentConfig: null,
                runtimeContext: { presetName: 'rp4', characterFile: 'ash.png' },
            });

            // The merge produces one entry per name. character-scope reef-rotation
            // wins, preset-scope lantern-protocol wins, global-only salt-mark-history.
            const byName = new Map(visible.map(s => [s.name, s]));

            expect(byName.has('reef-rotation')).toBe(true);
            expect(byName.has('lantern-protocol')).toBe(true);
            expect(byName.has('salt-mark-history')).toBe(true);

            expect(byName.get('reef-rotation').description).toMatch(/^CHARACTER:/);
            expect(byName.get('reef-rotation').scope.kind).toBe('character');

            expect(byName.get('lantern-protocol').description).toMatch(/^PRESET:/);
            expect(byName.get('lantern-protocol').scope.kind).toBe('preset');

            expect(byName.get('salt-mark-history').description).toMatch(/^GLOBAL:/);
            expect(byName.get('salt-mark-history').scope.kind).toBe('global');

            // Exactly 3 unique names — no duplicates from imperfect merge.
            expect(visible.length).toBe(3);
        });

        test('runtimeContext without presetName/characterFile collapses to global-only scope', async () => {
            currentSkillsList = async () => ([
                { name: 'a', scope: { kind: 'global' }, description: 'g' },
                { name: 'a', scope: { kind: 'preset', name: 'rp4' }, description: 'p' },
                { name: 'a', scope: { kind: 'character', characterFile: 'x.png' }, description: 'c' },
            ]);

            const res = await resolveAgentVisibleSkills({
                modeProfile: { skills: { visible: ['*'], deny: [] } },
                agentConfig: null,
                runtimeContext: {}, // No preset, no character: only global scope visible.
            });

            expect(res.length).toBe(1);
            expect(res[0].scope.kind).toBe('global');
            expect(res[0].description).toBe('g');
        });

        test('orch-preset overrides oai-preset when both scopes have the same skill name', async () => {
            currentSkillsList = async () => ([
                {
                    name: 'lantern-protocol',
                    description: 'GLOBAL: generic.',
                    scope: { kind: 'global' },
                },
                {
                    name: 'lantern-protocol',
                    description: 'PRESET: rp4 preset-tuned.',
                    scope: { kind: 'preset', name: 'rp4' },
                },
                {
                    name: 'lantern-protocol',
                    description: 'ORCH-PRESET: director/tactician-preset-tuned.',
                    scope: { kind: 'orch-preset', mode: 'director', name: 'tactician' },
                },
            ]);

            const visible = await resolveAgentVisibleSkills({
                modeProfile: { skills: { visible: ['*'], deny: [] } },
                agentConfig: null,
                runtimeContext: {
                    presetName: 'rp4',
                    orchPreset: { mode: 'director', name: 'tactician' },
                },
            });

            expect(visible.length).toBe(1);
            expect(visible[0].description).toMatch(/^ORCH-PRESET:/);
            expect(visible[0].scope.kind).toBe('orch-preset');
            expect(visible[0].scope.mode).toBe('director');
            expect(visible[0].scope.name).toBe('tactician');
        });

        test('character > orch-preset > oai-preset > global full precedence chain', async () => {
            currentSkillsList = async () => ([
                // reef-rotation at all 4 layers; character wins.
                { name: 'reef-rotation', description: 'GLOBAL',      scope: { kind: 'global' } },
                { name: 'reef-rotation', description: 'PRESET',      scope: { kind: 'preset', name: 'rp4' } },
                { name: 'reef-rotation', description: 'ORCH-PRESET', scope: { kind: 'orch-preset', mode: 'director', name: 'tactician' } },
                { name: 'reef-rotation', description: 'CHARACTER',   scope: { kind: 'character', characterFile: 'ash.png' } },
                // salt-mark at 3 layers (no character); orch-preset wins.
                { name: 'salt-mark',     description: 'GLOBAL',      scope: { kind: 'global' } },
                { name: 'salt-mark',     description: 'PRESET',      scope: { kind: 'preset', name: 'rp4' } },
                { name: 'salt-mark',     description: 'ORCH-PRESET', scope: { kind: 'orch-preset', mode: 'director', name: 'tactician' } },
                // moss-signal at 2 layers (no orch-preset override); preset wins.
                { name: 'moss-signal',   description: 'GLOBAL',      scope: { kind: 'global' } },
                { name: 'moss-signal',   description: 'PRESET',      scope: { kind: 'preset', name: 'rp4' } },
            ]);

            const visible = await resolveAgentVisibleSkills({
                modeProfile: { skills: { visible: ['*'], deny: [] } },
                agentConfig: null,
                runtimeContext: {
                    presetName: 'rp4',
                    orchPreset: { mode: 'director', name: 'tactician' },
                    characterFile: 'ash.png',
                },
            });

            const byName = new Map(visible.map(s => [s.name, s]));
            expect(byName.get('reef-rotation').description).toBe('CHARACTER');
            expect(byName.get('salt-mark').description).toBe('ORCH-PRESET');
            expect(byName.get('moss-signal').description).toBe('PRESET');
            expect(visible.length).toBe(3);
        });

        test('orch-preset filter is name+mode specific — wrong mode does not leak', async () => {
            currentSkillsList = async () => ([
                {
                    name: 'plan-x',
                    description: 'AGENDA scope',
                    scope: { kind: 'orch-preset', mode: 'agenda', name: 'foo' },
                },
                {
                    name: 'plan-x',
                    description: 'DIRECTOR scope (same name, different mode)',
                    scope: { kind: 'orch-preset', mode: 'director', name: 'foo' },
                },
                {
                    name: 'plan-x',
                    description: 'GLOBAL fallback',
                    scope: { kind: 'global' },
                },
            ]);

            const visible = await resolveAgentVisibleSkills({
                modeProfile: { skills: { visible: ['*'], deny: [] } },
                agentConfig: null,
                runtimeContext: {
                    orchPreset: { mode: 'agenda', name: 'foo' },
                },
            });

            expect(visible.length).toBe(1);
            expect(visible[0].description).toBe('AGENDA scope');
        });
    });

    describe('buildSkillRuntimeContext — orch-preset carrier', () => {
        let buildSkillRuntimeContext;
        beforeAll(async () => {
            const mod = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js');
            buildSkillRuntimeContext = mod.buildSkillRuntimeContext;
        });

        test('lifts orchPreset from third argument into runtimeContext', () => {
            const ctx = buildSkillRuntimeContext(
                { characterId: null },
                null,
                { mode: 'director', name: 'tactician' },
            );
            expect(ctx.orchPreset).toEqual({ mode: 'director', name: 'tactician' });
        });

        test('omits orchPreset when third argument is null (backward compatibility)', () => {
            const ctx = buildSkillRuntimeContext({ characterId: null }, null);
            expect(ctx.orchPreset).toBeUndefined();
        });

        test('omits orchPreset when third argument is malformed (no mode or no name)', () => {
            expect(buildSkillRuntimeContext(null, null, { mode: 'director' }).orchPreset).toBeUndefined();
            expect(buildSkillRuntimeContext(null, null, { name: 'x' }).orchPreset).toBeUndefined();
            expect(buildSkillRuntimeContext(null, null, {}).orchPreset).toBeUndefined();
        });

        test('resolves presetName when agent inherits orchestrator default preset or follows active main preset', () => {
            const inheritedFromPlugin = buildSkillRuntimeContext(
                {
                    extensionSettings: { orchestrator: { llmNodePresetName: 'SharedPluginPreset' } },
                },
                { promptPresetName: '' },
                { mode: 'loop', name: 'default' },
            );
            expect(inheritedFromPlugin.presetName).toBe('SharedPluginPreset');

            const inheritedFromAux = buildSkillRuntimeContext(
                {
                    extensionSettings: {
                        orchestrator: { llmNodePresetName: '' },
                        connectionManager: { auxiliaryPreset: 'GlobalAuxPreset' },
                    },
                },
                { promptPresetName: '' },
                { mode: 'spec', name: 'default' },
            );
            expect(inheritedFromAux.presetName).toBe('GlobalAuxPreset');

            const followingCurrentMain = buildSkillRuntimeContext(
                {
                    getPresetManager: (apiId) => (apiId === 'openai' ? { getSelectedPresetName: () => 'MainChatPreset' } : null),
                },
                { promptPresetName: 'luker:current-preset' },
                { mode: 'director', name: 'default' },
            );
            expect(followingCurrentMain.presetName).toBe('MainChatPreset');

            const directorMainSkipsAux = buildSkillRuntimeContext(
                {
                    extensionSettings: {
                        orchestrator: { llmNodePresetName: '' },
                        connectionManager: { auxiliaryPreset: 'GlobalAuxPreset' },
                    },
                },
                { promptPresetName: '' },
                { mode: 'director', name: 'default' },
                { role: 'main' },
            );
            expect(directorMainSkipsAux.presetName).toBeUndefined();
        });
    });
});

describe('multi-skill-visible-resolver', () => {
    // Case #78 — Multi-skill visible: director sees N skills; sub-agent inherits (ported from e2e).
    //
    // Spec:
    //   - Director's profile has 3+ visible skills (modeProfile.skills.visible
    //     is a list, not just '*').
    //   - Director's main agent prompt's `<available_skills>` block lists all 3.
    //   - A dispatched sub-agent (no per-agent skills override → inherits the
    //     mode default) sees the same 3.
    //
    // Source-of-truth: skill-resolution.js — `buildAvailableSkillsBlock`
    // renders the catalog block; `resolveAgentVisibleSkills` performs the
    // merge. When agentConfig.skills is absent / empty, modeProfile.skills
    // is the effective visible list.
    //
    // What we port to Jest:
    //   The two pure resolver tests — visibility/inheritance contracts that
    //   need only a stubbed `skills.list` and the resolver under test. No
    //   real director runtime, no mock LLM.
    //
    // The third case in the original e2e file ("live director dispatch:
    // main agent prompt + dispatched sub-agent payload both contain the
    // same `<available_skills>` block") stays as e2e — it asserts on the
    // HTTP request bodies the production director runtime sends through
    // the mock LLM, which is genuinely cross-module (preset library →
    // director-runtime → chat-completion adapter → outbound request).


    const SKILL_NAMES = ['reef-rotation', 'lantern-protocol', 'salt-mark-history'];

    let resolveAgentVisibleSkills;
    let buildAvailableSkillsBlock;
    let invalidateSkillInventory;

    beforeAll(async () => {
        const mod = await import('../../public/scripts/extensions/orchestrator/skill-resolution.js');
        resolveAgentVisibleSkills = mod.resolveAgentVisibleSkills;
        buildAvailableSkillsBlock = mod.buildAvailableSkillsBlock;
        invalidateSkillInventory = mod.invalidateSkillInventory;
    });

    beforeEach(() => {
        invalidateSkillInventory();
        currentSkillsList = async () => [];
    });

    describe('#78 — Multi-skill visible: director sees N skills; sub-agent inherits', () => {
        test('mode profile with 3 visible skills → resolver returns all 3 for main agent + each sub-agent that inherits', async () => {
            // Three global-scope skills with the three names.
            currentSkillsList = async () => SKILL_NAMES.map(n => ({
                name: n,
                description: `Description for ${n}.`,
                scope: { kind: 'global' },
            }));

            // Mode profile: explicitly visible = the 3 names (not '*').
            const modeProfile = {
                skills: {
                    visible: [...SKILL_NAMES],
                    deny: [],
                },
            };

            // Main agent: agentConfig=null → inherits modeProfile.
            const mainVisible = await resolveAgentVisibleSkills({
                modeProfile,
                agentConfig: null,
                runtimeContext: {},
            });

            // Sub-agent 1: agentConfig has no skills field → inherits.
            const sub1Visible = await resolveAgentVisibleSkills({
                modeProfile,
                agentConfig: { id: 'sub1', systemPrompt: 'x' },
                runtimeContext: {},
            });

            // Sub-agent 2: agentConfig.skills.visible = [] → inherits
            // (per resolver doc: empty agent visible means inherit mode).
            const sub2Visible = await resolveAgentVisibleSkills({
                modeProfile,
                agentConfig: { skills: { visible: [], deny: [] } },
                runtimeContext: {},
            });

            // Sub-agent 3: agentConfig.skills.visible = ['+', extra]
            //   → inherits + appends extra (extra isn't in inventory
            //     so it's filtered out; result equals mode default).
            const sub3Visible = await resolveAgentVisibleSkills({
                modeProfile,
                agentConfig: { skills: { visible: ['+', 'nonexistent-skill'], deny: [] } },
                runtimeContext: {},
            });

            const mainBlock = buildAvailableSkillsBlock(mainVisible);
            const sub1Block = buildAvailableSkillsBlock(sub1Visible);

            // All four agent shapes see the same 3 inherited skills.
            const expected = [...SKILL_NAMES].sort();
            expect(mainVisible.map(s => s.name).sort()).toEqual(expected);
            expect(sub1Visible.map(s => s.name).sort()).toEqual(expected);
            expect(sub2Visible.map(s => s.name).sort()).toEqual(expected);
            expect(sub3Visible.map(s => s.name).sort()).toEqual(expected);

            // The rendered catalog block enumerates all 3 names in both the
            // main-agent and sub-agent variants — proving the catalog is
            // identical, not just the resolved list.
            for (const name of SKILL_NAMES) {
                expect(mainBlock).toContain(name);
                expect(sub1Block).toContain(name);
            }
            expect(mainBlock).toContain('<available_skills>');
            expect(mainBlock).toContain('</available_skills>');
            expect(sub1Block).toContain('<available_skills>');
            expect(sub1Block).toContain('</available_skills>');
        });

        test('agent-level deny adds to mode deny (union); a sub-agent denying one of the 3 visible skills loses just that one', async () => {
            currentSkillsList = async () => SKILL_NAMES.map(n => ({
                name: n,
                description: `Description for ${n}.`,
                scope: { kind: 'global' },
            }));

            const modeProfile = {
                skills: { visible: [...SKILL_NAMES], deny: [] },
            };

            const subWithDeny = await resolveAgentVisibleSkills({
                modeProfile,
                agentConfig: { skills: { visible: [], deny: [SKILL_NAMES[1]] } },
                runtimeContext: {},
            });

            const expected = SKILL_NAMES.filter(n => n !== SKILL_NAMES[1]).sort();
            expect(subWithDeny.map(s => s.name).sort()).toEqual(expected);
        });
    });
});
