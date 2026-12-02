// Case #77 — Snapshot cache: hits and invalidates (ported from e2e).
//
// Spec:
//   - Same spec input twice → second is instant (cache hit).
//   - Change one field in spec → cache misses, full re-run.
//
// Source-of-truth: snapshot-cache.js — `canReuseLatestOrchestrationSnapshot`
// is the cache-hit predicate. It returns true iff the active snapshot's
// chatKey + anchorChatIndex + anchorHash all match the candidate anchor.

import { describe, test, expect, beforeEach } from '@jest/globals';
import * as sc from '../../public/scripts/extensions/orchestrator/snapshot-cache.js';

beforeEach(() => {
    sc.clearCacheForChatChange();
});

describe('#77 — Snapshot cache: hits and invalidates', () => {
    test('canReuseLatestOrchestrationSnapshot: returns false for any candidate against an empty cache (cold-start defensive contract)', () => {
        const candidate = { chatIndex: 4, hash: 'h_abcdef' };

        expect(sc.canReuseLatestOrchestrationSnapshot('char:x.png:cA', candidate)).toBe(false);
        expect(sc.canReuseLatestOrchestrationSnapshot('char:x.png:cB', candidate)).toBe(false);
        expect(sc.canReuseLatestOrchestrationSnapshot('char:x.png:cA', null)).toBe(false);
    });

    test('snapshot-cache module exposes the documented entry points: canReuseLatestOrchestrationSnapshot, getActiveSnapshot, refreshActiveSnapshotFromCache, getChatKey, storeCompletedOrchestrationSnapshot', () => {
        expect(typeof sc.canReuseLatestOrchestrationSnapshot).toBe('function');
        expect(typeof sc.getActiveSnapshot).toBe('function');
        expect(typeof sc.refreshActiveSnapshotFromCache).toBe('function');
        expect(typeof sc.getChatKey).toBe('function');
        expect(typeof sc.storeCompletedOrchestrationSnapshot).toBe('function');
    });

    test('full reuse roundtrip: seeded snapshot → canReuse returns true for same anchor; false for mismatched index / hash / chatKey', () => {
        const chatKey = 'char:ash.png:scenario-77';
        const anchorHash = 'h_anchor_77_canonical';
        const anchorChatIndex = 4;
        const capsuleText = 'Snapshot #77 cached capsule body for reuse assertion.';
        const stageOutputs = [{ id: 'stage-a', text: 'Stage A output.' }];

        const beforeCache = sc.canReuseLatestOrchestrationSnapshot(chatKey, {
            chatIndex: anchorChatIndex,
            hash: anchorHash,
        });
        expect(beforeCache).toBe(false);

        sc.setLatestOrchestrationSnapshotFromPick(chatKey, {
            chatIndex: anchorChatIndex,
            snapshot: {
                anchorHash,
                capsuleText,
                stageOutputs,
            },
        });

        const stored = sc.getActiveSnapshot();
        expect(stored).toBeTruthy();
        expect(stored.chatKey).toBe(chatKey);
        expect(stored.anchorChatIndex).toBe(anchorChatIndex);
        expect(stored.anchorHash).toBe(anchorHash);
        expect(stored.capsuleText).toBe(capsuleText);

        // AFTER seed: same anchor → reuse hit.
        expect(sc.canReuseLatestOrchestrationSnapshot(chatKey, {
            chatIndex: anchorChatIndex,
            hash: anchorHash,
        })).toBe(true);

        // Mismatched hash.
        expect(sc.canReuseLatestOrchestrationSnapshot(chatKey, {
            chatIndex: anchorChatIndex,
            hash: anchorHash + '_mutated',
        })).toBe(false);

        // Mismatched chatIndex.
        expect(sc.canReuseLatestOrchestrationSnapshot(chatKey, {
            chatIndex: anchorChatIndex + 100,
            hash: anchorHash,
        })).toBe(false);

        // Foreign chatKey.
        expect(sc.canReuseLatestOrchestrationSnapshot('char:foreign.png:other', {
            chatIndex: anchorChatIndex,
            hash: anchorHash,
        })).toBe(false);
    });

    test('supports chatIndex 0 for cache reuse', () => {
        const chatKey = 'char:ash.png:zero-index';
        sc.setLatestOrchestrationSnapshotFromPick(chatKey, {
            chatIndex: 0,
            snapshot: { anchorHash: 'h0', capsuleText: 'cap0', stageOutputs: [] },
        });
        expect(sc.canReuseLatestOrchestrationSnapshot(chatKey, { chatIndex: 0, hash: 'h0' })).toBe(true);
        expect(sc.canReuseLatestOrchestrationSnapshot(chatKey, { chatIndex: 1, hash: 'h0' })).toBe(false);
    });
});
