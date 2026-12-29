import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    RESERVED_LEDGER_PREFIX,
    createTurnLedgerManager,
} from '../../src/ai/turn-ledger.js';
import { recordVfsMutation } from '../../src/ai/vfs/path-utils.js';
import {
    getNamedDocRepo,
    getStorageEngine,
    initStorage,
    setReadOnly,
} from '../../src/storage/index.js';
import { NotFoundError, StorageReadOnlyError } from '../../src/storage/errors.js';
import { setDirtyListener } from '../../src/sync/in-progress-gate.js';

function makeOwnerDirs(rootDir, handle) {
    const userRoot = path.join(rootDir, handle);
    const statesDir = path.join(userRoot, 'states');
    fs.mkdirSync(userRoot, { recursive: true });
    return {
        root: userRoot,
        states: statesDir,
    };
}

describe.each(['fs', 'sqlite'])('src/ai/turn-ledger (%s engine)', (storageMode) => {
    let tempRoot;
    let owner;
    let dirtyCalls;

    beforeEach(async () => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `luker-turn-ledger-${storageMode}-`));
        const handle = 'tester';
        const directories = makeOwnerDirs(tempRoot, handle);
        owner = { handle, directories };

        await initStorage({
            mode: storageMode,
            directoriesByHandle: (h) => {
                if (h !== handle) throw new Error(`unexpected handle: ${h}`);
                return directories;
            },
        });

        dirtyCalls = [];
        setDirtyListener((info) => {
            dirtyCalls.push(info);
        });
        setReadOnly(false);
    });

    afterEach(() => {
        setDirtyListener(null);
        setReadOnly(false);
        try {
            getStorageEngine().close?.();
        } catch {
            // Engine may not support close (FsEngine).
        }
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('exports reserved ledger prefix constant', () => {
        expect(RESERVED_LEDGER_PREFIX).toBe('__luker_ai_turn_');
    });

    test('coalesces write(A -> B) then write(B -> C) into a single (A -> C) change', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-coalesce', tabId: 'tab-1' });

        const readBeforeFirst = jest.fn(() => ({ existed: true, value: { temperature: 0.7, max_tokens: 1000 } }));
        const readBeforeSecond = jest.fn(() => ({ existed: true, value: { temperature: 0.85, max_tokens: 1000 } }));

        ledger.recordMutation(owner, {
            turnId: 'turn-coalesce',
            resourceId: 'preset:openai:Default',
            path: '/preset/openai/Default.json',
            label: 'Default Preset',
            kind: 'json',
            readBefore: readBeforeFirst,
            readAfter: { existed: true, value: { temperature: 0.85, max_tokens: 1000 } },
        });

        ledger.recordMutation(owner, {
            turnId: 'turn-coalesce',
            resourceId: 'preset:openai:Default',
            path: '/preset/openai/Default.json',
            label: 'Default Preset',
            kind: 'json',
            readBefore: readBeforeSecond,
            readAfter: { existed: true, value: { temperature: 1.0, max_tokens: 1000 } },
        });

        expect(readBeforeFirst).toHaveBeenCalledTimes(1);
        expect(readBeforeSecond).not.toHaveBeenCalled();

        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-coalesce' });

        expect(summary.turnId).toBe('turn-coalesce');
        expect(summary.changes).toHaveLength(1);
        expect(summary.changes[0]).toEqual(expect.objectContaining({
            resourceId: 'preset:openai:Default',
            path: '/preset/openai/Default.json',
            label: 'Default Preset',
            action: 'modify',
        }));
        expect(summary.changes[0].unifiedDiff).toContain('-temperature: 0.7');
        expect(summary.changes[0].unifiedDiff).toContain('+temperature: 1');
        expect(summary.changes[0].unifiedDiff).not.toContain('0.85');
        expect(dirtyCalls).toHaveLength(1);
        expect(dirtyCalls[0].handle).toBe(owner.handle);
    });

    test('drops net no-op write(A -> B) then write(B -> A) with zero disk writes and zero dirty notifications', async () => {
        const ledger = createTurnLedgerManager();
        const repo = getNamedDocRepo();
        const saveSpy = jest.spyOn(repo, 'save');
        const deleteSpy = jest.spyOn(repo, 'delete');

        try {
            ledger.beginTurn(owner, { sessionId: 'sess-1', turnId: 'turn-noop', tabId: 'tab-1' });

            ledger.recordMutation(owner, {
                turnId: 'turn-noop',
                resourceId: 'preset:openai:Default',
                path: '/preset/openai/Default.json',
                label: 'Default Preset',
                kind: 'json',
                readBefore: { existed: true, value: { temperature: 0.7 } },
                readAfter: { existed: true, value: { temperature: 0.9 } },
            });

            ledger.recordMutation(owner, {
                turnId: 'turn-noop',
                resourceId: 'preset:openai:Default',
                path: '/preset/openai/Default.json',
                label: 'Default Preset',
                kind: 'json',
                readBefore: { existed: true, value: { temperature: 0.9 } },
                readAfter: { existed: true, value: { temperature: 0.7 } },
            });

            const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-1', turnId: 'turn-noop' });

            expect(summary).toEqual({ turnId: 'turn-noop', changes: [] });
            expect(saveSpy).not.toHaveBeenCalled();
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(dirtyCalls).toHaveLength(0);
            expect(await repo.list(owner.handle, 'globalStates')).toEqual([]);
        } finally {
            saveSpy.mockRestore();
            deleteSpy.mockRestore();
        }
    });

    test('allows zero-mutation turn finalize even in read-only mode without disk writes', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-ro', turnId: 'turn-ro-empty', tabId: null });
        setReadOnly(true);

        const summary = await ledger.finalizeTurn(owner, { sessionId: 'sess-ro', turnId: 'turn-ro-empty' });
        expect(summary).toEqual({ turnId: 'turn-ro-empty', changes: [] });
        expect(dirtyCalls).toHaveLength(0);
    });

    test('persists turn across manager instances and performs non-destructive 3-way revert in reverse order', async () => {
        const ledger1 = createTurnLedgerManager();
        ledger1.beginTurn(owner, { sessionId: 'sess-a', turnId: 'turn-persist-1', tabId: 'tab-a' });

        const cardBefore = { description: 'L1\nL2 orig\nL3\nL4\nL5\nL6 orig\nL7', name: 'Alice' };
        const cardAfter = { description: 'L1\nL2 A\nL3\nL4\nL5\nL6 orig\nL7', name: 'Alice' };
        const presetBefore = { max_tokens: 1000, temperature: 0.7 };
        const presetAfter = { max_tokens: 1000, temperature: 0.9 };

        ledger1.recordMutation(owner, {
            turnId: 'turn-persist-1',
            resourceId: 'card:Alice.png',
            path: '/character/by-avatar/Alice.png/card.json',
            label: 'Alice Card',
            kind: 'json',
            readBefore: { existed: true, value: cardBefore },
            readAfter: { existed: true, value: cardAfter },
        });
        ledger1.recordMutation(owner, {
            turnId: 'turn-persist-1',
            resourceId: 'preset:openai:Default',
            path: '/preset/openai/Default.json',
            label: 'Default Preset',
            kind: 'json',
            readBefore: { existed: true, value: presetBefore },
            readAfter: { existed: true, value: presetAfter },
        });

        await ledger1.finalizeTurn(owner, { sessionId: 'sess-a', turnId: 'turn-persist-1' });
        dirtyCalls.length = 0;

        // Simulate Session B edits after Session A finished, plus a fresh manager instance (server reload).
        const liveState = new Map([
            ['card:Alice.png', { existed: true, kind: 'json', value: { description: 'L1\nL2 A\nL3\nL4\nL5\nL6 B\nL7', name: 'Alice' } }],
            ['preset:openai:Default', { existed: true, kind: 'json', value: { max_tokens: 2048, temperature: 0.9 } }],
        ]);
        const applyOrder = [];

        const ledger2 = createTurnLedgerManager();
        const revertResult = await ledger2.revertTurn(owner, {
            turnId: 'turn-persist-1',
            readResourceState: async (record) => liveState.get(record.resourceId),
            applyResourceState: async ({ resourceId, action, nextValue }) => {
                applyOrder.push(resourceId);
                if (action === 'delete') {
                    liveState.set(resourceId, { existed: false, kind: 'json', value: null });
                } else {
                    liveState.set(resourceId, { existed: true, kind: 'json', value: nextValue });
                }
            },
        });

        expect(revertResult).toEqual({
            ok: true,
            reverted: ['preset:openai:Default', 'card:Alice.png'],
            skippedNoop: [],
            conflicts: [],
        });
        expect(applyOrder).toEqual(['preset:openai:Default', 'card:Alice.png']);
        expect(liveState.get('preset:openai:Default').value).toEqual({ max_tokens: 2048, temperature: 0.7 });
        expect(liveState.get('card:Alice.png').value).toEqual({
            description: 'L1\nL2 orig\nL3\nL4\nL5\nL6 B\nL7',
            name: 'Alice',
        });
        expect(dirtyCalls).toHaveLength(1);
    });

    test('prunes oldest stored turns beyond maxStoredTurns', async () => {
        const ledger = createTurnLedgerManager({ maxStoredTurns: 2 });
        const repo = getNamedDocRepo();

        for (const id of ['turn-1', 'turn-2', 'turn-3']) {
            ledger.beginTurn(owner, { sessionId: 'sess-prune', turnId: id, tabId: null });
            ledger.recordMutation(owner, {
                turnId: id,
                resourceId: `skill:global:${id}/SKILL.md`,
                path: `/skills/global/${id}/SKILL.md`,
                label: id,
                kind: 'text',
                readBefore: { existed: false, value: null },
                readAfter: { existed: true, value: `# ${id}\n` },
            });
            await ledger.finalizeTurn(owner, { sessionId: 'sess-prune', turnId: id });
        }

        expect(await repo.get(owner.handle, 'globalStates', `${RESERVED_LEDGER_PREFIX}turn-1`)).toBeNull();
        expect(await repo.get(owner.handle, 'globalStates', `${RESERVED_LEDGER_PREFIX}turn-2`)).not.toBeNull();
        expect(await repo.get(owner.handle, 'globalStates', `${RESERVED_LEDGER_PREFIX}turn-3`)).not.toBeNull();

        const indexDoc = await repo.get(owner.handle, 'globalStates', `${RESERVED_LEDGER_PREFIX}index`);
        expect(indexDoc.turns.map(t => t.turnId)).toEqual(['turn-2', 'turn-3']);
    });

    test('aborts atomically with zero disk writes when any resource conflicts during revertTurn preflight', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-mix', turnId: 'turn-mix', tabId: null });

        ledger.recordMutation(owner, {
            turnId: 'turn-mix',
            resourceId: 'res-conflict',
            path: '/preset/openai/A.json',
            label: 'Preset A',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.7 } },
            readAfter: { existed: true, value: { temperature: 0.9 } },
        });
        ledger.recordMutation(owner, {
            turnId: 'turn-mix',
            resourceId: 'res-noop',
            path: '/preset/openai/B.json',
            label: 'Preset B',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.5 } },
            readAfter: { existed: true, value: { temperature: 0.8 } },
        });
        ledger.recordMutation(owner, {
            turnId: 'turn-mix',
            resourceId: 'res-clean',
            path: '/preset/openai/C.json',
            label: 'Preset C',
            kind: 'json',
            readBefore: { existed: false, value: null },
            readAfter: { existed: true, value: { created: true } },
        });

        await ledger.finalizeTurn(owner, { sessionId: 'sess-mix', turnId: 'turn-mix' });

        const liveState = new Map([
            ['res-conflict', { existed: true, kind: 'json', value: { temperature: 1.2 } }],
            ['res-noop', { existed: true, kind: 'json', value: { temperature: 0.5 } }],
            ['res-clean', { existed: true, kind: 'json', value: { created: true } }],
        ]);
        const applied = [];

        const result = await ledger.revertTurn(owner, {
            turnId: 'turn-mix',
            readResourceState: async (record) => liveState.get(record.resourceId),
            applyResourceState: async ({ resourceId, action, nextValue }) => {
                applied.push({ resourceId, action, nextValue });
                if (action === 'delete') {
                    liveState.set(resourceId, { existed: false, kind: 'json', value: null });
                } else {
                    liveState.set(resourceId, { existed: true, kind: 'json', value: nextValue });
                }
            },
        });

        expect(result.ok).toBe(false);
        expect(result.reverted).toEqual([]);
        expect(result.skippedNoop).toEqual(['res-noop']);
        expect(result.conflicts).toHaveLength(1);
        expect(result.conflicts[0]).toEqual(expect.objectContaining({
            resourceId: 'res-conflict',
            path: '/preset/openai/A.json',
            label: 'Preset A',
            reason: expect.any(String),
        }));
        expect(applied).toEqual([]);
        expect(liveState.get('res-clean')).toEqual({ existed: true, kind: 'json', value: { created: true } });
        expect(liveState.get('res-conflict').value).toEqual({ temperature: 1.2 });
    });

    test('supports selective resourceIds revert leaving other resources in the turn untouched', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-sub', turnId: 'turn-sub', tabId: null });

        ledger.recordMutation(owner, {
            turnId: 'turn-sub',
            resourceId: 'res-a',
            path: '/preset/openai/A.json',
            label: 'Preset A',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.5 } },
            readAfter: { existed: true, value: { temperature: 0.9 } },
        });
        ledger.recordMutation(owner, {
            turnId: 'turn-sub',
            resourceId: 'res-b',
            path: '/preset/openai/B.json',
            label: 'Preset B',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.6 } },
            readAfter: { existed: true, value: { temperature: 1.0 } },
        });

        await ledger.finalizeTurn(owner, { sessionId: 'sess-sub', turnId: 'turn-sub' });

        const liveState = new Map([
            ['res-a', { existed: true, kind: 'json', value: { temperature: 0.9 } }],
            ['res-b', { existed: true, kind: 'json', value: { temperature: 1.0 } }],
        ]);

        const result = await ledger.revertTurn(owner, {
            turnId: 'turn-sub',
            resourceIds: ['res-a'],
            readResourceState: async (record) => liveState.get(record.resourceId),
            applyResourceState: async ({ resourceId, nextValue }) => {
                liveState.set(resourceId, { existed: true, kind: 'json', value: nextValue });
            },
        });

        expect(result).toEqual({
            ok: true,
            reverted: ['res-a'],
            skippedNoop: [],
            conflicts: [],
        });
        expect(liveState.get('res-a').value).toEqual({ temperature: 0.5 });
        expect(liveState.get('res-b').value).toEqual({ temperature: 1.0 });
    });

    test('enforces read-only guard on non-empty finalizeTurn and revertTurn, and throws NotFoundError for unknown turnId', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-err', turnId: 'turn-ro-fail', tabId: null });
        ledger.recordMutation(owner, {
            turnId: 'turn-ro-fail',
            resourceId: 'res-1',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { a: 1 } },
            readAfter: { existed: true, value: { a: 2 } },
        });

        setReadOnly(true);
        await expect(ledger.finalizeTurn(owner, { sessionId: 'sess-err', turnId: 'turn-ro-fail' }))
            .rejects.toBeInstanceOf(StorageReadOnlyError);

        setReadOnly(false);
        ledger.beginTurn(owner, { sessionId: 'sess-err', turnId: 'turn-ok', tabId: null });
        ledger.recordMutation(owner, {
            turnId: 'turn-ok',
            resourceId: 'res-1',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { a: 1 } },
            readAfter: { existed: true, value: { a: 2 } },
        });
        await ledger.finalizeTurn(owner, { sessionId: 'sess-err', turnId: 'turn-ok' });

        setReadOnly(true);
        await expect(ledger.revertTurn(owner, {
            turnId: 'turn-ok',
            readResourceState: async () => ({ existed: true, kind: 'json', value: { a: 2 } }),
            applyResourceState: async () => {},
        })).rejects.toBeInstanceOf(StorageReadOnlyError);

        setReadOnly(false);
        await expect(ledger.revertTurn(owner, {
            turnId: 'does-not-exist',
            readResourceState: async () => ({ existed: false, kind: 'json', value: null }),
            applyResourceState: async () => {},
        })).rejects.toBeInstanceOf(NotFoundError);
    });

    test('checkpointTurn persists in_progress snapshots without closing the turn, supports immediate revert, and cleans up on net no-op', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-cp', turnId: 'turn-cp-1', tabId: 'tab-1' });

        ledger.recordMutation(owner, {
            turnId: 'turn-cp-1',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { step: 0 } },
            readAfter: { existed: true, value: { step: 1 } },
        });

        const cp1 = await ledger.checkpointTurn(owner, { sessionId: 'sess-cp', turnId: 'turn-cp-1' });
        expect(cp1.status).toBe('in_progress');
        expect(cp1.changes).toHaveLength(1);
        expect(ledger.hasActiveTurn(owner, 'turn-cp-1')).toBe(true);

        const persistedMid = await ledger.getTurn(owner, 'turn-cp-1');
        expect(persistedMid?.status).toBe('in_progress');
        expect(persistedMid?.records).toHaveLength(1);

        // Simulate client disconnect evicting active in-memory turns -> persisted summary and revert still work
        ledger.evictTabActiveTurns(owner.handle, 'tab-1');
        expect(ledger.hasActiveTurn(owner, 'turn-cp-1')).toBe(false);

        const summaryAfterCrash = await ledger.getTurnSummary(owner, 'turn-cp-1');
        expect(summaryAfterCrash).toMatchObject({
            turnId: 'turn-cp-1',
            sessionId: 'sess-cp',
            status: 'in_progress',
        });
        expect(summaryAfterCrash.changes).toHaveLength(1);

        let liveValue = { step: 1 };
        const revertRes = await ledger.revertTurn(owner, {
            turnId: 'turn-cp-1',
            readResourceState: async () => ({ existed: true, kind: 'json', value: liveValue }),
            applyResourceState: async ({ nextValue }) => { liveValue = nextValue; },
        });
        expect(revertRes.ok).toBe(true);
        expect(liveValue).toEqual({ step: 0 });

        // Net no-op after an earlier checkpoint removes the previously persisted turn doc
        ledger.beginTurn(owner, { sessionId: 'sess-cp', turnId: 'turn-cp-noop', tabId: 'tab-2' });
        ledger.recordMutation(owner, {
            turnId: 'turn-cp-noop',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { flag: false } },
            readAfter: { existed: true, value: { flag: true } },
        });
        await ledger.checkpointTurn(owner, { sessionId: 'sess-cp', turnId: 'turn-cp-noop' });
        expect(await ledger.getTurn(owner, 'turn-cp-noop')).not.toBeNull();

        ledger.recordMutation(owner, {
            turnId: 'turn-cp-noop',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { flag: true } },
            readAfter: { existed: true, value: { flag: false } },
        });
        const finNoop = await ledger.finalizeTurn(owner, { sessionId: 'sess-cp', turnId: 'turn-cp-noop' });
        expect(finNoop.changes).toEqual([]);
        expect(await ledger.getTurn(owner, 'turn-cp-noop')).toBeNull();
    });

    test('transient tab disconnect preserves zero-mutation turns, offloads persisted turns to disk and rehydrates on resume, and blocks reopening reverted in-progress turns', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-reconn-empty', turnId: 'turn-reconn-empty', tabId: 'tab-1' });
        ledger.beginTurn(owner, { sessionId: 'sess-reconn-cp', turnId: 'turn-reconn-cp', tabId: 'tab-1' });

        ledger.recordMutation(owner, {
            turnId: 'turn-reconn-cp',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { count: 0 } },
            readAfter: { existed: true, value: { count: 1 } },
        });
        await ledger.checkpointTurn(owner, { sessionId: 'sess-reconn-cp', turnId: 'turn-reconn-cp' });

        // Transient WS disconnect: persisted turn offloads RAM snapshots; zero-mutation turn stays alive
        ledger.evictTabActiveTurns(owner.handle, 'tab-1');
        expect(ledger.hasActiveTurn(owner, 'turn-reconn-empty')).toBe(true);
        expect(ledger.hasActiveTurn(owner, 'turn-reconn-cp')).toBe(false);

        // Zero-mutation turn can still record its first write after disconnect
        ledger.recordMutation(owner, {
            turnId: 'turn-reconn-empty',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { flag: false } },
            readAfter: { existed: true, value: { flag: true } },
        });
        const emptyFin = await ledger.finalizeTurn(owner, { sessionId: 'sess-reconn-empty', turnId: 'turn-reconn-empty' });
        expect(emptyFin.changes).toHaveLength(1);

        // Offloaded persisted turn transparently rehydrates from disk preserving original T0 snapshot
        const admitted = await ledger.enterTurnOperation(owner, {
            sessionId: 'sess-reconn-cp',
            turnId: 'turn-reconn-cp',
        });
        expect(admitted).toEqual({ active: true, finalizing: false });
        ledger.recordMutation(owner, {
            turnId: 'turn-reconn-cp',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { count: 1 } },
            readAfter: { existed: true, value: { count: 2 } },
        });
        ledger.endTurnOperation(owner.handle, 'turn-reconn-cp');

        const cpFin = await ledger.finalizeTurn(owner, { sessionId: 'sess-reconn-cp', turnId: 'turn-reconn-cp' });
        expect(cpFin.changes).toHaveLength(1);
        expect(cpFin.changes[0].unifiedDiff).toContain('-count: 0');
        expect(cpFin.changes[0].unifiedDiff).toContain('+count: 2');
        expect(cpFin.changes[0].unifiedDiff).not.toContain('count: 1');

        // Reverting an in_progress turn closes it so it cannot be rehydrated as active
        ledger.beginTurn(owner, { sessionId: 'sess-rev-inprog', turnId: 'turn-rev-inprog', tabId: 'tab-2' });
        ledger.recordMutation(owner, {
            turnId: 'turn-rev-inprog',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { v: 'a' } },
            readAfter: { existed: true, value: { v: 'b' } },
        });
        await ledger.checkpointTurn(owner, { sessionId: 'sess-rev-inprog', turnId: 'turn-rev-inprog' });
        let live = { v: 'b' };
        const rev = await ledger.revertTurn(owner, {
            turnId: 'turn-rev-inprog',
            readResourceState: async () => ({ existed: true, kind: 'json', value: live }),
            applyResourceState: async ({ nextValue }) => { live = nextValue; },
        });
        expect(rev.ok).toBe(true);
        expect(live).toEqual({ v: 'a' });
        expect(await ledger.enterTurnOperation(owner, { sessionId: 'sess-rev-inprog', turnId: 'turn-rev-inprog' }))
            .toEqual({ active: false, finalizing: false });
    });

    test('finalizeTurn waits for in-flight turn operations to drain and includes their mutations', async () => {
        const ledger = createTurnLedgerManager();
        ledger.beginTurn(owner, { sessionId: 'sess-drain', turnId: 'turn-drain', tabId: 'tab-drain' });

        const entered = await ledger.enterTurnOperation(owner, {
            sessionId: 'sess-drain',
            turnId: 'turn-drain',
        });
        expect(entered).toEqual({ active: true, finalizing: false });

        let finalized = false;
        const finPromise = ledger.finalizeTurn(owner, { sessionId: 'sess-drain', turnId: 'turn-drain' }).then((res) => {
            finalized = true;
            return res;
        });

        // Allow microtasks to run; finalizeTurn must still be waiting on inFlightOps
        await Promise.resolve();
        await Promise.resolve();
        expect(finalized).toBe(false);

        // New operations arriving while finalizing are rejected
        const rejectedNewOp = await ledger.enterTurnOperation(owner, {
            sessionId: 'sess-drain',
            turnId: 'turn-drain',
        });
        expect(rejectedNewOp).toEqual({ active: false, finalizing: true });

        // The already-admitted in-flight operation finishes recording and exits
        ledger.recordMutation(owner, {
            turnId: 'turn-drain',
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            readBefore: { existed: true, value: { done: false } },
            readAfter: { existed: true, value: { done: true } },
        });
        ledger.endTurnOperation(owner.handle, 'turn-drain');

        const summary = await finPromise;
        expect(finalized).toBe(true);
        expect(summary.changes).toHaveLength(1);
        expect(summary.changes[0].unifiedDiff).toContain('+done: true');
    });

    test('recordVfsMutation still delivers onMutated before rethrowing when turnLedger.recordMutation fails', async () => {
        const ledger = createTurnLedgerManager();
        const delivered = [];
        const ctx = {
            owner,
            turnLedger: ledger,
            turnId: 'turn-missing',
            onMutated: (event) => delivered.push(event),
        };

        await expect(recordVfsMutation(ctx, {
            resourceId: 'settings:global_variables',
            path: '/settings/global_variables.json',
            label: 'Global Variables',
            kind: 'json',
            beforeSnapshot: { existed: true, value: { a: 1 } },
            afterSnapshot: { existed: true, value: { a: 2 } },
            event: { domain: 'settings', target: 'global_variables', action: 'write' },
        })).rejects.toThrow(/is not active/);

        expect(delivered).toEqual([
            { domain: 'settings', target: 'global_variables', action: 'write' },
        ]);
    });

    test('tracks finalized full/partial revert state, prevents double-revert clobbering, and returns accurate status & index summaries', async () => {
        const ledger = createTurnLedgerManager();
        const begun = ledger.beginTurn(owner, { sessionId: 'sess-state', source: 'cli' });
        expect(begun.turnId).toMatch(/^turn_/);
        expect(begun.source).toBe('cli');

        ledger.recordMutation(owner, {
            turnId: begun.turnId,
            resourceId: 'preset:openai:P1',
            path: '/preset/openai/P1.json',
            label: 'Preset P1',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.5 } },
            readAfter: { existed: true, value: { temperature: 0.8 } },
        });
        ledger.recordMutation(owner, {
            turnId: begun.turnId,
            resourceId: 'preset:openai:P2',
            path: '/preset/openai/P2.json',
            label: 'Preset P2',
            kind: 'json',
            readBefore: { existed: true, value: { temperature: 0.6 } },
            readAfter: { existed: true, value: { temperature: 0.9 } },
        });
        await ledger.finalizeTurn(owner, { sessionId: 'sess-state', turnId: begun.turnId });

        const listedBefore = await ledger.listTurns(owner);
        const idxBefore = listedBefore.turns.find(t => t.turnId === begun.turnId);
        expect(idxBefore).toMatchObject({
            turnId: begun.turnId,
            source: 'cli',
            status: 'finalized',
            revertedResourceIds: [],
        });
        expect(idxBefore.changes).toEqual([
            { resourceId: 'preset:openai:P1', path: '/preset/openai/P1.json', label: 'Preset P1', action: 'modify' },
            { resourceId: 'preset:openai:P2', path: '/preset/openai/P2.json', label: 'Preset P2', action: 'modify' },
        ]);

        const liveState = new Map([
            ['preset:openai:P1', { existed: true, kind: 'json', value: { temperature: 0.8 } }],
            ['preset:openai:P2', { existed: true, kind: 'json', value: { temperature: 0.9 } }],
        ]);

        // Rejects unknown resourceIds explicitly
        await expect(ledger.revertTurn(owner, {
            turnId: begun.turnId,
            resourceIds: ['preset:openai:NOPE'],
            readResourceState: async (rec) => liveState.get(rec.resourceId),
            applyResourceState: async () => {},
        })).rejects.toThrow(/unknown resourceId/i);

        // Partial revert transitions status to partially_reverted
        const partialRes = await ledger.revertTurn(owner, {
            turnId: begun.turnId,
            resourceIds: ['preset:openai:P1'],
            readResourceState: async (rec) => liveState.get(rec.resourceId),
            applyResourceState: async ({ resourceId, nextValue }) => {
                liveState.set(resourceId, { existed: true, kind: 'json', value: nextValue });
            },
        });
        expect(partialRes).toEqual({
            ok: true,
            reverted: ['preset:openai:P1'],
            skippedNoop: [],
            conflicts: [],
        });
        const partialSummary = await ledger.getTurnSummary(owner, begun.turnId);
        expect(partialSummary.status).toBe('partially_reverted');
        expect(partialSummary.revertedResourceIds).toEqual(['preset:openai:P1']);
        expect(partialSummary.revertedAt).toBeTruthy();

        // User manually edits P1 back to 0.8 after partial revert -> reverting remaining turn must NOT clobber P1 again
        liveState.set('preset:openai:P1', { existed: true, kind: 'json', value: { temperature: 0.8 } });
        const fullRes = await ledger.revertTurn(owner, {
            turnId: begun.turnId,
            readResourceState: async (rec) => liveState.get(rec.resourceId),
            applyResourceState: async ({ resourceId, nextValue }) => {
                liveState.set(resourceId, { existed: true, kind: 'json', value: nextValue });
            },
        });
        expect(fullRes).toEqual({
            ok: true,
            reverted: ['preset:openai:P2'],
            skippedNoop: ['preset:openai:P1'],
            conflicts: [],
        });
        expect(liveState.get('preset:openai:P1').value).toEqual({ temperature: 0.8 });
        expect(liveState.get('preset:openai:P2').value).toEqual({ temperature: 0.6 });

        // Both getTurnSummary and listTurns faithfully report status === 'reverted'
        const finalSummary = await ledger.getTurnSummary(owner, begun.turnId);
        expect(finalSummary.status).toBe('reverted');
        expect(finalSummary.revertedResourceIds).toEqual(['preset:openai:P1', 'preset:openai:P2']);
        const listedAfter = await ledger.listTurns(owner);
        const idxAfter = listedAfter.turns.find(t => t.turnId === begun.turnId);
        expect(idxAfter.status).toBe('reverted');
        expect(idxAfter.revertedResourceIds).toEqual(['preset:openai:P1', 'preset:openai:P2']);
    });
});
