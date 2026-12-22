/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    if (globalThis.jQuery) return;
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

const mockChat = [];
const mockEmit = jest.fn(async () => {});
const mockSaveChatConditional = jest.fn(async () => {});
const mockCallGenericPopup = jest.fn();
const mockRebuildVariablesFromChat = jest.fn();

jest.unstable_mockModule('../../public/script.js', () => ({
    chat: mockChat,
    eventSource: { emit: mockEmit, on: jest.fn() },
    event_types: {
        CHARACTER_MESSAGE_RENDERED: 'CHARACTER_MESSAGE_RENDERED',
        USER_MESSAGE_RENDERED: 'USER_MESSAGE_RENDERED',
        MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
        MESSAGE_SENT: 'MESSAGE_SENT',
        MESSAGE_EDITED: 'MESSAGE_EDITED',
        MESSAGE_SWIPED: 'MESSAGE_SWIPED',
        MESSAGE_DELETED: 'MESSAGE_DELETED',
        MESSAGE_SWIPE_DELETED: 'MESSAGE_SWIPE_DELETED',
        CHAT_CHANGED: 'CHAT_CHANGED',
        MORE_MESSAGES_LOADED: 'MORE_MESSAGES_LOADED',
    },
    saveChatConditional: mockSaveChatConditional,
}));

jest.unstable_mockModule('../../public/scripts/popup.js', () => ({
    callGenericPopup: mockCallGenericPopup,
    POPUP_TYPE: { CONFIRM: 2 },
}));

jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => String.raw({ raw: strings }, ...values),
    translate: (text) => text,
}));

jest.unstable_mockModule('../../public/scripts/variable-op-log/index.js', () => ({
    rebuildVariablesFromChat: mockRebuildVariablesFromChat,
}));

let openVarOpsPanel;

beforeAll(async () => {
    loadRealJQuery();
    globalThis.structuredClone ??= (v) => JSON.parse(JSON.stringify(v));
    ({ openVarOpsPanel } = await import('../../public/scripts/variable-op-log/panel.js'));
});

beforeEach(() => {
    jest.clearAllMocks();
    mockChat.length = 0;
    document.body.innerHTML = '';
});

describe('variable-op-log panel', () => {
    test('does not mutate message.extra when user cancels popup', async () => {
        const message = { mes: 'hello' };
        mockChat.push(message);
        mockCallGenericPopup.mockResolvedValueOnce(false);

        await openVarOpsPanel(0);

        expect(message.extra).toBeUndefined();
        expect(mockSaveChatConditional).not.toHaveBeenCalled();
    });

    test('typing via input preserves DOM node identity and commits on Save', async () => {
        const message = {
            mes: 'hello',
            extra: { var_ops: [{ op: 'setvar', key: 'hp', value: '10' }] },
        };
        mockChat.push(message);
        mockCallGenericPopup.mockImplementationOnce(async (root) => {
            const keyInput = root.find('.var-ops-panel__key')[0];
            const valueInput = root.find('.var-ops-panel__value')[0];
            keyInput.value = 'mp';
            $(keyInput).trigger('input');
            valueInput.value = '42';
            $(valueInput).trigger('input');
            expect(root.find('.var-ops-panel__key')[0]).toBe(keyInput);
            expect(root.find('.var-ops-panel__value')[0]).toBe(valueInput);
            return true;
        });

        await openVarOpsPanel(0);

        expect(message.extra.var_ops).toEqual([{ op: 'setvar', key: 'mp', value: '42' }]);
        expect(mockRebuildVariablesFromChat).toHaveBeenCalledTimes(1);
        expect(mockSaveChatConditional).toHaveBeenCalledTimes(1);
        expect(mockEmit).toHaveBeenCalledWith('MESSAGE_EDITED', 0);
    });

    test('aborts Save without calling saveChatConditional if chat[messageId] changed while popup was open', async () => {
        const message = {
            mes: 'old',
            extra: { var_ops: [{ op: 'setvar', key: 'hp', value: '10' }] },
        };
        const replacement = {
            mes: 'new',
            extra: { var_ops: [{ op: 'setvar', key: 'gold', value: '99' }] },
        };
        mockChat.push(message);
        mockCallGenericPopup.mockImplementationOnce(async () => {
            mockChat[0] = replacement;
            return true;
        });

        await openVarOpsPanel(0);

        expect(replacement.extra.var_ops).toEqual([{ op: 'setvar', key: 'gold', value: '99' }]);
        expect(mockSaveChatConditional).not.toHaveBeenCalled();
        expect(mockRebuildVariablesFromChat).not.toHaveBeenCalled();
    });

    test('filters forbidden keys and hides button when all ops are removed', async () => {
        document.body.innerHTML = '<div class="mes" mesid="0"><div class="mes_var_ops" style="display:block"></div></div>';
        const message = {
            mes: 'hello',
            extra: { var_ops: [{ op: 'setvar', key: '__proto__', value: 'bad' }] },
        };
        mockChat.push(message);
        mockCallGenericPopup.mockResolvedValueOnce(true);

        await openVarOpsPanel(0);

        expect(message.extra.var_ops).toEqual([]);
        expect(document.querySelector('.mes_var_ops').style.display).toBe('none');
    });
});
