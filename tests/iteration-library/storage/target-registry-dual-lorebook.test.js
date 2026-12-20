import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createTargetRegistry } from '/scripts/iteration-library/storage/target-registry.js';

let registerTarget;
let resolveTarget;

beforeEach(() => {
    ({ registerTarget, resolveTarget } = createTargetRegistry());
});

describe('lorebook target registration: orch vs CEA', () => {
    test('orch-lorebook and lorebook resolve to distinct handlers', () => {
        const ceaH = { read: jest.fn(), write: jest.fn(), describe: () => 'cea' };
        const orchH = { read: jest.fn(), write: jest.fn(), describe: () => 'orch' };
        registerTarget('lorebook', ceaH);
        registerTarget('orch-lorebook', orchH);
        expect(resolveTarget({ type: 'lorebook', name: 'A' })).toBe(ceaH);
        expect(resolveTarget({ type: 'orch-lorebook', name: 'A', _op: { kind: 'update' } })).toBe(orchH);
    });

    test('boot order does not matter (orch first, then CEA)', () => {
        const orchH = { read: jest.fn(), write: jest.fn(), describe: () => 'orch' };
        const ceaH = { read: jest.fn(), write: jest.fn(), describe: () => 'cea' };
        registerTarget('orch-lorebook', orchH);
        registerTarget('lorebook', ceaH);
        expect(resolveTarget({ type: 'lorebook' })).toBe(ceaH);
        expect(resolveTarget({ type: 'orch-lorebook' })).toBe(orchH);
    });

    test('registering the same type twice still warns (covers the legacy collision shape)', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const h1 = { read: () => {}, write: () => {}, describe: () => 'a' };
        const h2 = { read: () => {}, write: () => {}, describe: () => 'b' };
        registerTarget('lorebook', h1);
        registerTarget('lorebook', h2);
        expect(warn).toHaveBeenCalled();
        expect(resolveTarget({ type: 'lorebook' })).toBe(h2);
        warn.mockRestore();
    });
});
