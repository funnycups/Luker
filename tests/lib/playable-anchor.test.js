// tests/lib/playable-anchor.test.js
import { describe, test, expect } from '@jest/globals';
import { getStringHash } from '../../public/scripts/lib/string-hash.js';
import {
    normalizeAnchorChatIndex,
    getAnchorMessageAt,
    extractLastUserMessage,
    hashAnchorText,
    computeLastUserAnchorCore,
    isChatAnchorHashValid,
} from '../../public/scripts/lib/playable-anchor.js';
import {
    buildLastUserAnchorFromMessages as buildOrchAnchor,
    isStoredOrchestrationSnapshotValidForMessages,
} from '../../public/scripts/extensions/orchestrator/anchors.js';
import {
    buildLastUserAnchorFromMessages as buildSearchAnchor,
} from '../../public/scripts/extensions/search-tools/anchors.js';

const CHAT = [
    { is_system: true, mes: 'The tide tables are pinned above the chart desk.' },
    { is_user: false, mes: '*Ash unrolls the western channel map.*' },
    { is_user: true, mes: 'Mark the reef where the buoy broke loose.', swipe_id: 2 },
    { is_system: true, mes: 'Lantern trimmed.' },
    { is_user: false, mes: '"There — past the second shoal."' },
];
const HASH = String(getStringHash(CHAT[2].mes));

describe('lib/playable-anchor', () => {
    test('normalizeAnchorChatIndex returns a non-negative integer or -1 for invalid inputs', () => {
        expect(normalizeAnchorChatIndex(0)).toBe(0);
        expect(normalizeAnchorChatIndex('0')).toBe(0);
        expect(normalizeAnchorChatIndex(3.9)).toBe(3);
        expect(normalizeAnchorChatIndex('4')).toBe(4);
        expect(normalizeAnchorChatIndex(-1)).toBe(-1);
        expect(normalizeAnchorChatIndex('x')).toBe(-1);
        expect(normalizeAnchorChatIndex('')).toBe(-1);
        expect(normalizeAnchorChatIndex(null)).toBe(-1);
        expect(normalizeAnchorChatIndex(undefined)).toBe(-1);
        expect(normalizeAnchorChatIndex(false)).toBe(-1);
    });

    test('getAnchorMessageAt resolves raw 0-based chat indices regardless of is_system', () => {
        expect(getAnchorMessageAt(CHAT, 0)).toEqual({ index: 0, message: CHAT[0] });
        expect(getAnchorMessageAt(CHAT, 2)).toEqual({ index: 2, message: CHAT[2] });
        expect(getAnchorMessageAt(CHAT, 4)).toEqual({ index: 4, message: CHAT[4] });
        expect(getAnchorMessageAt(CHAT, -1)).toBeNull();
        expect(getAnchorMessageAt(CHAT, 9)).toBeNull();
        expect(getAnchorMessageAt('not a chat', 0)).toBeNull();
    });

    test('extractLastUserMessage finds the last user turn or reports none', () => {
        expect(extractLastUserMessage(CHAT)).toEqual({ index: 2, message: CHAT[2] });
        expect(extractLastUserMessage(null)).toEqual({ index: -1, message: null });
        expect(extractLastUserMessage([])).toEqual({ index: -1, message: null });
    });

    test('hashAnchorText is the stringified cyrb53 of the text', () => {
        expect(hashAnchorText('abc')).toBe(String(getStringHash('abc')));
        expect(hashAnchorText(undefined)).toBe(String(getStringHash('')));
    });

    test('computeLastUserAnchorCore reports 0-based index, message, and hash independent of is_system', () => {
        expect(computeLastUserAnchorCore(CHAT)).toEqual({ index: 2, message: CHAT[2], hash: HASH });
        const hiddenEarlier = CHAT.map((m, idx) => (idx < 2 ? { ...m, is_system: true } : m));
        expect(computeLastUserAnchorCore(hiddenEarlier)).toEqual({ index: 2, message: CHAT[2], hash: HASH });
    });

    test('computeLastUserAnchorCore returns null without a user turn', () => {
        expect(computeLastUserAnchorCore([{ is_user: false, mes: 'x' }])).toBeNull();
        expect(computeLastUserAnchorCore(undefined)).toBeNull();
    });

    test('isChatAnchorHashValid requires a user turn at chatIndex with matching hash and tolerates is_system', () => {
        expect(isChatAnchorHashValid(CHAT, 2, HASH)).toBe(true);
        expect(isChatAnchorHashValid(CHAT, 2, `  ${HASH} `)).toBe(true);
        const hiddenUser = CHAT.map((m, idx) => (idx === 2 ? { ...m, is_system: true } : m));
        expect(isChatAnchorHashValid(hiddenUser, 2, HASH)).toBe(true);
        expect(isChatAnchorHashValid(CHAT, 4, HASH)).toBe(false);
        expect(isChatAnchorHashValid(CHAT, 2, '')).toBe(false);
        expect(isChatAnchorHashValid(CHAT, 2, '123')).toBe(false);
        expect(isChatAnchorHashValid(CHAT, -1, HASH)).toBe(false);
    });
});

describe('anchor wrappers keep their plugin shapes', () => {
    test('orchestrator anchor carries chatIndex, swipeId, hash independent of is_system', () => {
        expect(buildOrchAnchor(CHAT)).toEqual({ chatIndex: 2, swipeId: 2, hash: HASH });
        const hiddenEarlier = CHAT.map((m, idx) => (idx < 2 ? { ...m, is_system: true } : m));
        expect(buildOrchAnchor(hiddenEarlier)).toEqual({ chatIndex: 2, swipeId: 2, hash: HASH });
    });

    test('search-tools anchor carries chatIndex, floor, hash independent of is_system', () => {
        expect(buildSearchAnchor(CHAT)).toEqual({ chatIndex: 2, floor: 3, hash: HASH });
        const hiddenEarlier = CHAT.map((m, idx) => (idx < 2 ? { ...m, is_system: true } : m));
        expect(buildSearchAnchor(hiddenEarlier)).toEqual({ chatIndex: 2, floor: 3, hash: HASH });
    });

    test('orchestrator snapshot validity follows capsule text and message hash, surviving /hide', () => {
        expect(isStoredOrchestrationSnapshotValidForMessages(2, { anchorHash: HASH, capsuleText: 'Ash marks the reef.' }, CHAT)).toBe(true);
        const hiddenUser = CHAT.map((m, i) => (i === 2 ? { ...m, is_system: true } : m));
        expect(isStoredOrchestrationSnapshotValidForMessages(2, { anchorHash: HASH, capsuleText: 'Ash marks the reef.' }, hiddenUser)).toBe(true);
        expect(isStoredOrchestrationSnapshotValidForMessages(2, { anchorHash: HASH, capsuleText: '' }, CHAT)).toBe(false);
        const edited = CHAT.map((m, i) => (i === 2 ? { ...m, mes: 'Mark the northern shoal instead.' } : m));
        expect(isStoredOrchestrationSnapshotValidForMessages(2, { anchorHash: HASH, capsuleText: 'Ash marks the reef.' }, edited)).toBe(false);
    });

    test('search-tools anchor hash tracks text edits without changing a captured anchor', () => {
        const captured = buildSearchAnchor(CHAT);
        const edited = CHAT.map((message, index) => (index === 2 ? { ...message, mes: 'Mark the northern shoal instead.' } : message));
        expect(buildSearchAnchor(edited)).toEqual({ chatIndex: 2, floor: 3, hash: String(getStringHash(edited[2].mes)) });
        expect(buildSearchAnchor(edited).hash).not.toBe(HASH);
        expect(captured).toEqual({ chatIndex: 2, floor: 3, hash: HASH });
    });
});
