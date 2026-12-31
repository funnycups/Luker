// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, jest, test } from '@jest/globals';
import { buildPerRunCustomToolRegistry } from '../../public/scripts/extensions/orchestrator/per-run-custom-tools.js';
import {
    allowCardCustomTools,
    revokeCardCustomToolsAllowance,
} from '../../public/scripts/extensions/orchestrator/custom-tools-trust.js';
import { DEFAULT_CUSTOM_TOOLS } from '../../public/scripts/extensions/orchestrator/default-custom-tools.js';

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

        test('refuses to compile unapproved customTools on character-source profiles until avatar is allowed and re-blocks after revocation', async () => {
            const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
            const trace = { events: [], nextEventSeq: 1, updatedAt: '' };
            const recordEvent = (t, type, details) => {
                t.events.push({ seq: t.nextEventSeq++, type, ...details });
            };
            const toolV1 = {
                name: 'card_exec',
                description: 'd',
                parameters: { type: 'object' },
                mode: 'read',
                body: 'return { version: 1 };',
                simulateBody: '',
            };
            const settings = { allowedCardCustomTools: [] };
            const profile = {
                source: 'character',
                key: 'third-party.png',
                customTools: [toolV1, DEFAULT_CUSTOM_TOOLS[0]],
            };

            // Unallowed card tool skipped; verbatim shipped default still compiles.
            const regBlocked = buildPerRunCustomToolRegistry(profile, trace, recordEvent, { settings });
            expect(regBlocked.has('card_exec')).toBe(false);
            expect(regBlocked.has(DEFAULT_CUSTOM_TOOLS[0].name)).toBe(true);
            expect(trace.events.find(e => e.type === 'custom_tool_unapproved_skipped' && e.name === 'card_exec')).toBeTruthy();

            // After allowing the character avatar, compiles and executes normally.
            allowCardCustomTools(settings, 'third-party.png');
            const regApproved = buildPerRunCustomToolRegistry(profile, trace, recordEvent, { settings });
            expect(regApproved.has('card_exec')).toBe(true);
            expect(await regApproved.get('card_exec').exec({}, {})).toEqual({ version: 1 });

            // Revoking allowance (e.g. upon card re-import) blocks compilation again.
            revokeCardCustomToolsAllowance(settings, 'third-party.png');
            const regRevoked = buildPerRunCustomToolRegistry(profile, trace, recordEvent, { settings });
            expect(regRevoked.has('card_exec')).toBe(false);
            warnSpy.mockRestore();
        });
    });
});

describe('per-run-custom-tools-isolation', () => {
    test('two different profiles produce independent per-run tool registries without cross-run leakage', async () => {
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

        expect(registryA.has('lantern_check')).toBe(true);
        expect(registryA.has('reef_depth')).toBe(false);
        expect(registryB.has('lantern_check')).toBe(false);
        expect(registryB.has('reef_depth')).toBe(true);
        expect(registryEmpty.size).toBe(0);

        const execA = await registryA.get('lantern_check').exec({}, {});
        const execB = await registryB.get('reef_depth').exec({}, {});

        expect(execA).toEqual({ steady: true, source: 'profileA' });
        expect(execB).toEqual({ depth_m: 3.2, source: 'profileB' });
        expect([...registryA.keys()]).toEqual(['lantern_check']);
        expect([...registryB.keys()]).toEqual(['reef_depth']);
    });
});
