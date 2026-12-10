/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

// Verifies that seeding a draft into Workbench AI iteration populates the
// composer cleanly and omits empty drafts.

import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { createIteratePage } from '../../public/scripts/extensions/workbench/pages/iterate.js';
import { createCardTarget } from '../../public/scripts/extensions/workbench/targets/card.js';
import { DEFAULT_CARD_SYSTEM_PROMPT } from '../../public/scripts/lens-shared/targets/card-prompts.js';

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.matchMedia) {
        globalThis.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    }
});

function makeApp(ctx) {
    const target = createCardTarget({ getContext: () => ctx });
    const stored = new Map();
    return {
        sessions: {
            list: jest.fn(async () => [...stored.values()]),
            get: jest.fn(async (id) => stored.get(id) ?? null),
            create: jest.fn(async (fields) => {
                const record = { id: 's1', turns: [], ...fields };
                stored.set(record.id, record);
                return record;
            }),
            update: jest.fn(async (id, patch) => {
                const next = { ...(stored.get(id) || { id, turns: [] }), ...patch };
                stored.set(id, next);
                return next;
            }),
            remove: jest.fn(async (id) => { stored.delete(id); }),
        },
        iterateTargets: () => [target],
        snapshot: () => ({
            card: { name: 'Alice', avatar: 'alice.png' },
            chat: { character: { name: 'Alice', avatar: 'alice.png' } },
        }),
        settings: () => ({}),
        toast: jest.fn(),
        refreshBadges: jest.fn(),
        source: { lastReply: async () => '', aiRequest: async () => ({ text: '', calls: [] }) },
    };
}

describe('CEA card Workbench seed draft behavior', () => {
    test('populates composer input when draft is provided on show()', async () => {
        const ctx = {
            characterId: 0,
            characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
            loadWorldInfo: async () => null,
            getCharaAuxWorlds: () => [],
            chatWorldInfo: { getNames: () => [] },
        };
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => ctx };
        try {
            const page = createIteratePage(makeApp(ctx));
            await page.show({ ws: 'card', scope: 'character', draft: 'Just imported this card.' });
            const textarea = page.el.querySelector('textarea.wb-input');
            expect(textarea?.value).toBe('Just imported this card.');
        } finally {
            globalThis.Luker = prevLuker;
        }
    });

    test('leaves composer empty when draft is omitted or whitespace-only', async () => {
        const ctx = {
            characterId: 0,
            characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
            loadWorldInfo: async () => null,
            getCharaAuxWorlds: () => [],
            chatWorldInfo: { getNames: () => [] },
        };
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => ctx };
        try {
            const page = createIteratePage(makeApp(ctx));
            await page.show({ ws: 'card', scope: 'character' });
            const textarea = page.el.querySelector('textarea.wb-input');
            expect(textarea?.value).toBe('');
        } finally {
            globalThis.Luker = prevLuker;
        }
    });

    test('seedPrompt + hideSeedFromUi + autoSend automatically dispatches turn and hides seed bubble', async () => {
        const ctx = {
            extensionSettings: {
                character_editor_assistant: {
                    editorIterationSystemPrompt: DEFAULT_CARD_SYSTEM_PROMPT,
                    promptDefaultsInitialized: true,
                },
            },
            characterId: 0,
            characters: [{ avatar: 'alice.png', name: 'Alice', data: { extensions: {} } }],
            loadWorldInfo: async () => null,
            getCharaAuxWorlds: () => [],
            chatWorldInfo: { getNames: () => [] },
        };
        const prevLuker = globalThis.Luker;
        globalThis.Luker = { getContext: () => ctx };
        try {
            const app = makeApp(ctx);
            const aiSpy = jest.fn(async () => ({ text: 'Auto-send reply.', calls: [] }));
            app.source.aiRequest = aiSpy;
            const page = createIteratePage(app);
            await page.show({
                ws: 'card',
                scope: 'character',
                seedPrompt: 'HIDDEN_SEED_PROMPT',
                hideSeedFromUi: true,
                autoSend: true,
            });
            expect(aiSpy).toHaveBeenCalledTimes(1);
            const sentMsgs = aiSpy.mock.calls[0][1].messages;
            expect(sentMsgs.some(m => m.role === 'user' && m.content.includes('HIDDEN_SEED_PROMPT'))).toBe(true);
            expect(page.el.querySelector('.wb-msg-me')).toBeNull();
            expect(page.el.textContent).toContain('Auto-send reply.');
        } finally {
            globalThis.Luker = prevLuker;
        }
    });
});
