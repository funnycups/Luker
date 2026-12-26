// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';

import { IGNORE_SYMBOL } from '../../public/scripts/constants.js';
import {
    hasMessageReasoning,
    isBlankMessageText,
    isHiddenChatMessage,
    resolveToolInvocationOwners,
} from '../../public/scripts/generation/orchestrator.js';

describe('generation orchestrator pure prompt filters', () => {
    test('isBlankMessageText detects non-strings and whitespace-only strings', () => {
        expect(isBlankMessageText('')).toBe(true);
        expect(isBlankMessageText('   \n\t ')).toBe(true);
        expect(isBlankMessageText(null)).toBe(true);
        expect(isBlankMessageText(undefined)).toBe(true);
        expect(isBlankMessageText('hello')).toBe(false);
    });

    test('hasMessageReasoning checks reasoning text, blocks, and details', () => {
        expect(hasMessageReasoning({ extra: {} })).toBe(false);
        expect(hasMessageReasoning({ extra: { reasoning: '   ' } })).toBe(false);
        expect(hasMessageReasoning({ extra: { reasoning: 'step 1' } })).toBe(true);
        expect(hasMessageReasoning({ extra: { reasoning_blocks: [{ type: 'thinking' }] } })).toBe(true);
        expect(hasMessageReasoning({ extra: { reasoning_details: [{ id: 1 }] } })).toBe(true);
    });

    test('isHiddenChatMessage checks missing message, is_system, and IGNORE_SYMBOL', () => {
        expect(isHiddenChatMessage(null)).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', is_system: true })).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', extra: { [IGNORE_SYMBOL]: true } })).toBe(true);
        expect(isHiddenChatMessage({ mes: 'hi', is_system: false, extra: {} })).toBe(false);
    });

    test('resolveToolInvocationOwners maps closed, hidden, and pure-tool-round summaries', () => {
        const userTurn = { is_user: true, mes: 'Q' };
        const hiddenOwner = { is_user: false, is_system: true, mes: 'hidden', extra: { finish_reason: 'stop' } };
        const closedSummary = { is_system: true, mes: '', extra: { isSmallSys: true, tool_invocations: [{ id: '1' }] } };
        const finalOwner = { is_user: false, is_system: false, mes: 'Final', extra: { finish_reason: 'stop' } };
        const rawChat = [userTurn, hiddenOwner, closedSummary, finalOwner];
        const coreChat = [userTurn, closedSummary, finalOwner];

        const owners = resolveToolInvocationOwners(rawChat, coreChat);
        expect(owners.get(1)).toEqual({
            hidden: true,
            ownerCoreIndex: -1,
            inOpenTail: false,
        });

        // Pure tool round: summary directly follows user turn; owner is the assistant turn after it.
        const pureSummary = { is_system: true, mes: '', extra: { isSmallSys: true, tool_invocations: [{ id: '2' }] } };
        const pureRaw = [userTurn, pureSummary, finalOwner];
        const pureCore = [userTurn, pureSummary, finalOwner];
        const pureOwners = resolveToolInvocationOwners(pureRaw, pureCore);
        expect(pureOwners.get(1)).toEqual({
            hidden: false,
            ownerCoreIndex: 2,
            inOpenTail: false,
        });

        // Mid-round open tail: no assistant reply yet.
        const openRaw = [userTurn, pureSummary];
        const openCore = [userTurn, pureSummary];
        const openOwners = resolveToolInvocationOwners(openRaw, openCore);
        expect(openOwners.get(1)).toEqual({
            hidden: false,
            ownerCoreIndex: -1,
            inOpenTail: true,
        });
    });
});
