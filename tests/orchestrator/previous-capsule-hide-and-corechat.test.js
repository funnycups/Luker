/**
 * Regression tests for issue #88:
 *  1) `getPreviousOrchestrationCapsuleText` validating against regex-mutated /
 *     filtered `payload.coreChat` instead of raw `context.chat`.
 *  2) Persisted anchor snapshots keyed by `playableFloor` drifting and
 *     colliding whenever earlier messages are hidden (`is_system: true`).
 *  3) One-shot v1 → v2 floor-log migration rekeying legacy `/playableFloor`
 *     commits to their invariant 0-based `commit.floor` (`chatIndex`).
 */

import { describe, test, expect, beforeEach } from '@jest/globals';

import { createFloorStateWithDeps } from '../../public/scripts/floor-state.js';
import {
    constants as bindingConstants,
    loadAnchorMap,
    migrateLegacyAnchorsIfNeeded,
    pickLatestValidSnapshot,
} from '../../public/scripts/extensions/orchestrator/persistence.js';
import {
    buildLastUserAnchorFromMessages,
} from '../../public/scripts/extensions/orchestrator/anchors.js';
import {
    clearCacheForChatChange,
    getLoadedAnchorMap,
    getPreviousOrchestrationCapsuleText,
    loadOrchestratorChatState,
    persistEditedSnapshotToFloorState,
    storeCompletedOrchestrationSnapshot,
} from '../../public/scripts/extensions/orchestrator/snapshot-cache.js';

function makeStore() {
    const data = new Map();
    return {
        async getChatState(ns) {
            const k = String(ns ?? '').trim().toLowerCase();
            const v = data.get(k);
            return { ok: true, state: v == null ? null : structuredClone(v) };
        },
        async updateChatState(ns, updater) {
            const k = String(ns ?? '').trim().toLowerCase();
            const current = data.get(k) ?? null;
            const next = await updater(current == null ? null : structuredClone(current));
            if (next === null || next === undefined) {
                data.delete(k);
            } else {
                data.set(k, structuredClone(next));
            }
            return { ok: true, state: data.get(k) ?? null, updated: true };
        },
        async deleteChatState(ns) {
            data.delete(String(ns ?? '').trim().toLowerCase());
            return { ok: true };
        },
        _raw: data,
    };
}

async function buildObjectPatchOperationsAsync(prev, next) {
    const { compare } = await import('../../public/scripts/util/fast-json-patch.js');
    return compare(prev ?? {}, next ?? {});
}

function makeContext(chatRef) {
    const store = makeStore();
    const fsDeps = {
        getChatState: store.getChatState.bind(store),
        updateChatState: store.updateChatState.bind(store),
        deleteChatState: store.deleteChatState.bind(store),
        buildObjectPatchOperationsAsync,
        getChat: () => chatRef.value,
        getTarget: () => ({ avatar_url: 'alice.png', file_name: 'chat-issue-88' }),
    };
    const context = {
        resolveChatStateTarget: fsDeps.getTarget,
        characterId: 0,
        characters: [{ avatar: 'alice.png' }],
        chatId: 'chat-issue-88',
        getCurrentChatId: () => 'chat-issue-88',
        getChatState: fsDeps.getChatState,
        updateChatState: fsDeps.updateChatState,
        deleteChatState: fsDeps.deleteChatState,
        buildObjectPatchOperationsAsync,
        async createFloorState({ namespace }) {
            return createFloorStateWithDeps({ namespace }, fsDeps);
        },
    };
    Object.defineProperty(context, 'chat', {
        get() { return chatRef.value; },
    });
    return { store, context };
}

function userMsg(text, { is_system = false, swipe_id = 0 } = {}) {
    return { is_user: true, is_system, mes: String(text), swipe_id };
}

function asstMsg(text, { is_system = false, swipe_id = 0 } = {}) {
    return { is_user: false, is_system, mes: String(text), swipe_id };
}

beforeEach(() => {
    clearCacheForChatChange();
});

describe('orchestrator previous capsule & hide-immune anchor coords (#88)', () => {
    test('getPreviousOrchestrationCapsuleText validates against context.chat even when payload.coreChat is regex-blanked or rewritten', async () => {
        const chatRef = {
            value: [
                asstMsg('Opening greeting.'),
                userMsg('Turn 1 user prompt'),
            ],
        };
        const { context } = makeContext(chatRef);
        await loadOrchestratorChatState(context);

        const anchor1 = buildLastUserAnchorFromMessages(chatRef.value);
        await storeCompletedOrchestrationSnapshot(context, anchor1, 'Capsule for turn 1', []);

        // Turn 2 arrives; coreChat has turn 1 blanked by a visibility-window regex
        // (e.g. memory-graph's llmVisibleRecentMessages) or rewritten by a prompt-only regex.
        chatRef.value.push(asstMsg('Turn 1 reply.'), userMsg('Turn 2 user prompt'));
        const coreChat = chatRef.value.map((m, idx) => (idx <= 1 ? { ...m, mes: '' } : { ...m }));

        const prev = await getPreviousOrchestrationCapsuleText(context, { coreChat });
        expect(prev).toBe('Capsule for turn 1');
    });

    test('sliding-window /hide across 11 turns never collides keys or breaks previous-capsule continuity', async () => {
        const chatRef = { value: [asstMsg('Greeting')] };
        const { context } = makeContext(chatRef);
        await loadOrchestratorChatState(context);

        // Run 11 turns. Starting from turn 6, progressively mark older messages
        // is_system: true so non-system count stays pinned at 10 (exact repro of #88).
        for (let turn = 1; turn <= 11; turn += 1) {
            chatRef.value.push(userMsg(`User turn ${turn}`));

            if (turn >= 6) {
                const hideCount = (turn - 5) * 2;
                for (let i = 0; i < hideCount; i += 1) {
                    chatRef.value[i].is_system = true;
                }
            }
            // Also test asymmetric hide: an early user message is hidden while its reply is not.
            if (turn === 11) {
                chatRef.value[19].is_system = true; // Turn 10 user hidden, Turn 10 assistant visible
                chatRef.value[20].is_system = false;
            }

            const payload = {
                coreChat: chatRef.value.filter(m => !m.is_system).map(m => ({ ...m })),
            };
            const prev = await getPreviousOrchestrationCapsuleText(context, payload);
            expect(prev).toBe(turn === 1 ? '' : `Capsule turn ${turn - 1}`);

            const anchor = buildLastUserAnchorFromMessages(chatRef.value);
            await storeCompletedOrchestrationSnapshot(context, anchor, `Capsule turn ${turn}`, []);

            chatRef.value.push(asstMsg(`Assistant turn ${turn}`));
        }

        // All 11 turns must have distinct keys in the anchor map (no /10 overwrites).
        const map = getLoadedAnchorMap(context);
        expect(Object.keys(map)).toHaveLength(11);

        // pickLatestValidSnapshot and persistEditedSnapshotToFloorState must still succeed
        // after hiding earlier floors.
        const latest = pickLatestValidSnapshot(context, map);
        expect(latest?.snapshot.capsuleText).toBe('Capsule turn 11');

        const editResult = await persistEditedSnapshotToFloorState(context, {
            ...latest.snapshot,
            anchorChatIndex: latest.chatIndex,
            capsuleText: 'Edited capsule turn 11',
        });
        expect(editResult.ok).toBe(true);
    });

    test('supports user message at chatIndex 0 without greeting', async () => {
        const chatRef = { value: [userMsg('First message is user')] };
        const { context } = makeContext(chatRef);
        await loadOrchestratorChatState(context);

        const a0 = buildLastUserAnchorFromMessages(chatRef.value);
        expect(a0.chatIndex).toBe(0);
        await storeCompletedOrchestrationSnapshot(context, a0, 'Capsule at index 0', []);

        // Hide message 0, then send turn 2
        chatRef.value[0].is_system = true;
        chatRef.value.push(asstMsg('Reply 0'), userMsg('Turn 2'));

        const prev = await getPreviousOrchestrationCapsuleText(context, {
            coreChat: chatRef.value.filter(m => !m.is_system),
        });
        expect(prev).toBe('Capsule at index 0');
    });

    test('v1 → v2 migration rekeys collided /10 floor-log commits to commit.floor and recovers every turn', async () => {
        const chatRef = { value: [asstMsg('Greeting')] };
        for (let turn = 1; turn <= 7; turn += 1) {
            chatRef.value.push(userMsg(`User ${turn}`), asstMsg(`Asst ${turn}`));
        }
        // Mark first 4 messages hidden (same state as sliding-window hide).
        for (let i = 0; i < 4; i += 1) chatRef.value[i].is_system = true;

        const { store, context } = makeContext(chatRef);

        // Seed a v1 floor log where turns 5, 6, 7 all collided on path '/10'.
        const legacyPaths = [2, 4, 6, 8, 10, 10, 10];
        const commits = [];
        for (let turn = 1; turn <= 7; turn += 1) {
            const chatIndex = (turn * 2) - 1;
            const anchor = buildLastUserAnchorFromMessages(chatRef.value.slice(0, chatIndex + 1));
            commits.push({
                floor: chatIndex,
                swipeId: 0,
                patches: [{
                    op: 'add',
                    path: `/${legacyPaths[turn - 1]}`,
                    value: {
                        anchorHash: anchor.hash,
                        capsuleText: `Recovered turn ${turn}`,
                        stageOutputs: [],
                    },
                }],
            });
        }
        store._raw.set(bindingConstants.SCHEMA_NAMESPACE, { version: 1 });
        store._raw.set(`${bindingConstants.STATE_NAMESPACE}__floor_log`, { version: 1, commits });

        const migration = await migrateLegacyAnchorsIfNeeded(context);
        expect(migration.migrated).toBe(true);
        expect(store._raw.get(bindingConstants.SCHEMA_NAMESPACE)).toEqual({ version: bindingConstants.SCHEMA_VERSION });

        const map = await loadAnchorMap(context);
        // Every turn is now stored under its true 0-based chatIndex (1, 3, 5, 7, 9, 11, 13).
        expect(Object.keys(map).map(Number).sort((a, b) => a - b)).toEqual([1, 3, 5, 7, 9, 11, 13]);
        expect(map[9].capsuleText).toBe('Recovered turn 5');
        expect(map[11].capsuleText).toBe('Recovered turn 6');
        expect(map[13].capsuleText).toBe('Recovered turn 7');
    });
});
