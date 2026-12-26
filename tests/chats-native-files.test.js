// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import { validateFileUploadName } from '../src/endpoints/files.js';
import { formatOpenAIChatMessages } from '../public/scripts/lib/tool-turn-replay.js';

describe('Server file upload filename validation (src/endpoints/files.js)', () => {
    test('allows whitelisted document extensions and plain text', () => {
        const allowed = [
            '170000_1.pdf',
            '170000_2.pptx',
            '170000_3.ppt',
            '170000_4.docx',
            '170000_5.doc',
            '170000_6.xlsx',
            '170000_7.xls',
            '170000_8.odt',
            '170000_9.odp',
            '170000_10.ods',
            '170000_11.rtf',
            '170000_12.epub',
            '170000_13.txt',
        ];
        for (const name of allowed) {
            expect(validateFileUploadName(name)).toEqual({ error: false });
        }
    });

    test('rejects executables, macro-enabled office files, scripts, and traversal paths', () => {
        const rejected = [
            'evil.exe',
            'shell.php',
            'script.js',
            'page.html',
            'macro.docm',
            'macro.xlsm',
            'macro.pptm',
            '../escape.pdf',
            '.hidden.pdf',
            'has space.pdf',
        ];
        for (const name of rejected) {
            expect(validateFileUploadName(name).error).toBe(true);
        }
    });
});

describe('formatOpenAIChatMessages forwards extra.files onto chat prompts', () => {
    test('forwards message extra.files array when present and omits it when absent', () => {
        const pdfEntry = {
            url: '/user/files/1_a.pdf',
            name: 'manual.pdf',
            mimeType: 'application/pdf',
            binary: true,
        };
        const formatted = formatOpenAIChatMessages(
            [
                { is_user: true, name: 'User', mes: 'With file', extra: { files: [pdfEntry] } },
                { is_user: false, name: 'Assistant', mes: 'Plain reply', extra: {} },
            ],
            {
                currentApi: 'openai',
                currentModel: 'gpt-5',
                namesBehavior: 0,
                selectedGroup: null,
                name1: 'User',
                name2: 'Assistant',
                characterNamesBehavior: { NONE: 0, DEFAULT: 1, CONTENT: 2, COMPLETION: 3 },
                systemMessageTypes: { NARRATOR: 'narrator' },
                ignoreSymbol: null,
                getMediaDisplay: () => 'list',
                getMediaIndex: () => 0,
            },
        );

        // formatOpenAIChatMessages returns chat messages in reverse chronological order
        expect(formatted[1].role).toBe('user');
        expect(formatted[1].files).toEqual([pdfEntry]);
        expect(formatted[0].role).toBe('assistant');
        expect('files' in formatted[0]).toBe(false);
    });
});
