// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { getTextWithoutAttachments, replaceAttachmentText } from '../../public/scripts/extensions/vectors/attachment-text.js';

describe('getTextWithoutAttachments', () => {
    test.each([
        [{ mes: 'file text\n\n Who is Veyra? ', extra: { fileLength: 11 } }, 'Who is Veyra?'],
        [{ mes: 'file text\n\n', extra: { fileLength: 11 } }, ''],
        [{ mes: ' Who is Veyra? ', extra: {} }, 'Who is Veyra?'],
        [{ mes: 'Who is Veyra?' }, 'Who is Veyra?'],
        [{ mes: null, extra: null }, ''],
        [undefined, ''],
    ])('%j -> %j', (message, expected) => {
        expect(getTextWithoutAttachments(message)).toBe(expected);
    });
});

describe('replaceAttachmentText', () => {
    const FILE = 'Dust and ledgers. '.repeat(20);

    test.each([
        ['shorter chunks', 'Dust and ledgers.', 'Who is Veyra?'],
        ['chunks longer than the file', `${FILE}\n${FILE}`, 'Who is Veyra?'],
        ['a message without a question', 'Dust and ledgers.', ''],
    ])('keeps the question apart from %s', (_name, chunks, question) => {
        const fileLength = FILE.length + 2;
        // Another prompt build can remove fileLength from the shared object in the meantime.
        const extra = { files: [{ name: 'lore.txt', url: '/user/files/lore.txt' }] };
        const chatMessage = { is_user: true, mes: question, extra };
        const promptMessage = { ...chatMessage, mes: `${FILE}\n\n${question}` };
        const savedChatMessage = structuredClone(chatMessage);

        replaceAttachmentText(promptMessage, fileLength, chunks);

        expect(promptMessage.mes).toBe(`${chunks}\n\n${question}`);
        expect(getTextWithoutAttachments(promptMessage)).toBe(question);
        expect(promptMessage.extra.files).toEqual(savedChatMessage.extra.files);
        expect(chatMessage).toEqual(savedChatMessage);
    });
});
