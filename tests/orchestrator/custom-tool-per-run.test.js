// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import { buildPerRunCustomToolRegistry } from '../../public/scripts/extensions/orchestrator/per-run-custom-tools.js';

describe('custom-tool-per-run', () => {
    // tests/orchestrator/custom-tool-per-run.test.js

    describe('buildPerRunCustomToolRegistry', () => {
        test('returns empty map when profile has no customTools', () => {
            expect(buildPerRunCustomToolRegistry({}, null).size).toBe(0);
            expect(buildPerRunCustomToolRegistry(null, null).size).toBe(0);
        });

        test('compiles a valid entry into an exec + schema', async () => {
            const profile = {
                customTools: [
                    { name: 'echo', description: 'd', parameters: {}, mode: 'read', body: 'return { got: args.x };', simulateBody: '' },
                ],
            };
            const reg = buildPerRunCustomToolRegistry(profile, null);
            const entry = reg.get('echo');
            expect(entry.mode).toBe('read');
            expect(entry.source).toBe('profile');
            expect(entry.schema.function.name).toBe('echo');
            const result = await entry.exec({ x: 1 }, {});
            expect(result).toEqual({ got: 1 });
        });

        test('compiles simulateBody when present', async () => {
            const profile = {
                customTools: [
                    { name: 'w', description: 'd', parameters: {}, mode: 'write',
                        body: 'throw new Error("nope");',
                        simulateBody: 'return { ok: true, simulated: true, value: args.v };' },
                ],
            };
            const reg = buildPerRunCustomToolRegistry(profile, null);
            const entry = reg.get('w');
            const result = await entry.simulate({ v: 7 }, {});
            expect(result).toEqual({ ok: true, simulated: true, value: 7 });
        });

        test('skips entries whose body fails to compile (warns + trace event)', () => {
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const trace = { events: [], nextEventSeq: 1, updatedAt: '' };
            // Stand-in for runtime-trace's `recordOrchestrationRuntimeEvent`,
            // which the runtime callers inject. Mirrors the canonical helper's
            // shape: pushes `{ seq, at, type, ...details }` and advances seq /
            // updatedAt.
            const recordEvent = (t, type, details) => {
                const event = { seq: Number(t.nextEventSeq || 1), at: new Date().toISOString(), type: String(type), ...details };
                t.events.push(event);
                t.nextEventSeq = event.seq + 1;
                t.updatedAt = event.at;
            };
            const profile = {
                customTools: [
                    { name: 'good', description: 'd', parameters: {}, mode: 'read', body: 'return 1;', simulateBody: '' },
                    { name: 'bad', description: 'd', parameters: {}, mode: 'read', body: 'this is not js)))', simulateBody: '' },
                ],
            };
            const reg = buildPerRunCustomToolRegistry(profile, trace, recordEvent);
            expect(reg.has('good')).toBe(true);
            expect(reg.has('bad')).toBe(false);
            expect(trace.events.find(e => e.type === 'custom_tool_compile_failed' && e.name === 'bad')).toBeTruthy();
            expect(trace.updatedAt).not.toBe('');
            warnSpy.mockRestore();
        });

        test('compile failure without recordEvent is tolerated (no throw, no event)', () => {
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const trace = { events: [], nextEventSeq: 1 };
            const profile = {
                customTools: [
                    { name: 'bad', description: 'd', parameters: {}, mode: 'read', body: '!!!', simulateBody: '' },
                ],
            };
            expect(() => buildPerRunCustomToolRegistry(profile, trace, null)).not.toThrow();
            expect(trace.events).toHaveLength(0);
            warnSpy.mockRestore();
        });

        test('simulate is null when simulateBody is empty/missing', () => {
            const profile = {
                customTools: [
                    { name: 'a', description: 'd', parameters: {}, mode: 'write', body: 'return {};', simulateBody: '' },
                ],
            };
            const reg = buildPerRunCustomToolRegistry(profile, null);
            expect(reg.get('a').simulate).toBeNull();
        });

        test('trace=null is tolerated (no throw)', () => {
            const profile = {
                customTools: [
                    { name: 'bad', description: 'd', parameters: {}, mode: 'read', body: '!!!', simulateBody: '' },
                ],
            };
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            expect(() => buildPerRunCustomToolRegistry(profile, null)).not.toThrow();
            warnSpy.mockRestore();
        });
    });
});

describe('per-run-custom-tools-isolation', () => {
    // Case #72 — Per-run custom tools: registration isolation (ported from e2e).
    //
    // Spec:
    //   - Run A registers a per-run custom tool X (via profile.customTools[]).
    //   - Run B (next turn) with a DIFFERENT profile does NOT see X.
    //   - Restart server → no leakage across sessions.
    //
    // Layering note (from per-run-custom-tools.js):
    //   Layer-2 (`EXTENSION_REGISTRY` in register-custom-tool.js) is a
    //   module-global Map persisted nowhere — extensions register tools at
    //   startup; those tools are visible for the lifetime of the page.
    //
    //   Layer-3 (per-run) is built from `profile.customTools[]` by
    //   `buildPerRunCustomToolRegistry(profile, ...)` at the start of each
    //   run. It is scoped to ONE invocation; the next run rebuilds from
    //   whatever profile is then active.
    //
    // This test exercises Layer-3 isolation: two different profiles produce
    // two different per-run registries. The "no cross-restart bleed-through"
    // half collapses to "calling the builder again with an empty profile
    // returns an empty Map" — there is no persistent state to leak because
    // the per-run registry is built from a profile object passed at
    // invocation time, not pulled from disk/storage.


    describe('#72 — Per-run custom tools: registration isolation', () => {
        test('two different profiles produce two different per-run tool registries; tools do not leak across runs', async () => {
            const profileA = {
                customTools: [
                    {
                        name: 'lantern_check',
                        description: 'Returns whether the lantern flame is steady.',
                        mode: 'read',
                        body: 'return { steady: true, source: "profileA" };',
                        simulateBody: '',
                        parameters: { type: 'object', properties: {} },
                    },
                ],
            };
            const profileB = {
                customTools: [
                    {
                        name: 'reef_depth',
                        description: 'Reads the reef depth at a coordinate.',
                        mode: 'read',
                        body: 'return { depth_m: 3.2, source: "profileB" };',
                        simulateBody: '',
                        parameters: { type: 'object', properties: {} },
                    },
                ],
            };
            const profileEmpty = {};

            const registryA = buildPerRunCustomToolRegistry(profileA, null);
            const registryB = buildPerRunCustomToolRegistry(profileB, null);
            const registryEmpty = buildPerRunCustomToolRegistry(profileEmpty, null);

            // Profile A's registry contains lantern_check, not reef_depth.
            expect(registryA.has('lantern_check')).toBe(true);
            expect(registryA.has('reef_depth')).toBe(false);

            // Profile B's registry contains reef_depth, not lantern_check.
            expect(registryB.has('lantern_check')).toBe(false);
            expect(registryB.has('reef_depth')).toBe(true);

            // Empty profile produces an empty registry.
            expect(registryEmpty.size).toBe(0);

            // Execute each tool to verify the body code closed over its
            // own source and didn't leak into the other registry.
            const entryA = registryA.get('lantern_check');
            const execA = await entryA.exec({}, {});
            const entryB = registryB.get('reef_depth');
            const execB = await entryB.exec({}, {});

            expect(execA).toEqual({ steady: true, source: 'profileA' });
            expect(execB).toEqual({ depth_m: 3.2, source: 'profileB' });

            expect([...registryA.keys()]).toEqual(['lantern_check']);
            expect([...registryB.keys()]).toEqual(['reef_depth']);
        });

        test('per-run registry does not persist across server restart (no on-disk leak)', () => {
            // First "run" — register a Layer-3 tool via a profile and exercise it.
            const beforeRestartReg = buildPerRunCustomToolRegistry({
                customTools: [{
                    name: 'salt_mark_count',
                    description: 'Counts salt-mark drifter skiffs in view.',
                    mode: 'read',
                    body: 'return { count: 4, ephemeral: true };',
                    parameters: { type: 'object', properties: {} },
                }],
            }, null);
            expect(beforeRestartReg.has('salt_mark_count')).toBe(true);

            // Simulated "after restart" — a fresh build call with no profile.
            // The per-run registry is built from a profile object passed at
            // invocation time, so there is no persistent state to leak. A
            // fresh build with an empty profile must produce an empty
            // registry, proving no cross-restart bleed-through.
            const afterRestartReg = buildPerRunCustomToolRegistry({}, null);
            expect(afterRestartReg.size).toBe(0);
            expect([...afterRestartReg.keys()]).toEqual([]);
        });
    });
});
