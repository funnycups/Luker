/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later
import { TextDecoder, TextEncoder } from 'node:util';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { SCRIPT_EXPORT_NAMES } from './bookmarks/_mocks/script-exports.js';
import { formatOpenAIChatMessages } from '../public/scripts/lib/tool-turn-replay.js';

Object.assign(globalThis, { TextEncoder, TextDecoder });

const extractTextFromPDF = jest.fn(async () => 'Extracted PDF body text');
const extractTextFromEpub = jest.fn(async () => 'Extracted EPUB body text');
const extractTextFromOffice = jest.fn(async () => 'Should never run on upload');
const extractTextFromHTML = jest.fn(async (blob) => await blob.text());
const extractTextFromMarkdown = jest.fn(async (blob) => await blob.text());
const callGenericPopup = jest.fn();

const toastr = {
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
    success: jest.fn(),
};
globalThis.toastr = toastr;

function makeJQuery() {
    const fn = jest.fn((selector) => {
        const el = typeof selector === 'string' && selector.trim().startsWith('<')
            ? (() => {
                const div = document.createElement('div');
                div.innerHTML = selector;
                return div.firstElementChild || div;
            })()
            : null;
        const api = {
            0: el,
            length: el ? 1 : 0,
            trigger: jest.fn(() => api),
            find: jest.fn(() => api),
            addClass: jest.fn(() => api),
            removeClass: jest.fn(() => api),
            text: jest.fn(() => api),
            attr: jest.fn(() => api),
            val: jest.fn(() => api),
            on: jest.fn(() => api),
            off: jest.fn(() => api),
        };
        return api;
    });
    return fn;
}
globalThis.$ = makeJQuery();
globalThis.jQuery = globalThis.$;

jest.unstable_mockModule('../public/script.js', () => ({
    ...Object.fromEntries(SCRIPT_EXPORT_NAMES.map(name => [name, () => {}])),
    addCopyToCodeBlocks: jest.fn(),
    appendMediaToMessage: jest.fn(),
    characters: [],
    chat: [],
    chat_metadata: {},
    chatElement: null,
    clearChat: jest.fn(),
    converter: { makeHtml: (s) => s },
    eventSource: { on: jest.fn(), off: jest.fn(), once: jest.fn(), emit: jest.fn(async () => {}) },
    event_types: {
        CHAT_CHANGED: 'chat_changed',
        FILE_ATTACHMENT_DELETED: 'file_attachment_deleted',
        MESSAGE_FILE_EMBEDDED: 'message_file_embedded',
    },
    getCharacterCreatorNotes: jest.fn(() => ''),
    getCharacterName: jest.fn(() => ''),
    getCurrentChatId: jest.fn(() => 'chat-1'),
    getMediaDisplay: jest.fn(() => 'list'),
    getMediaIndex: jest.fn(() => 0),
    getRequestHeaders: jest.fn(() => ({ 'Content-Type': 'application/json' })),
    getSystemMessageByType: jest.fn(() => ''),
    name2: 'Assistant',
    neutralCharacterName: 'Neutral',
    patchChatMessages: jest.fn(async () => true),
    printMessages: jest.fn(),
    refreshSwipeButtons: jest.fn(),
    reloadCurrentChat: jest.fn(),
    saveChatConditional: jest.fn(async () => {}),
    saveSettingsDebounced: jest.fn(),
    substituteParams: jest.fn((x) => x),
    system_message_types: {},
    this_chid: 0,
    updateChatMetadata: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    selected_group: null,
}));

jest.unstable_mockModule('../public/scripts/power-user.js', () => ({
    power_user: {},
}));

jest.unstable_mockModule('../public/scripts/utils.js', () => ({
    extractTextFromHTML,
    extractTextFromMarkdown,
    extractTextFromPDF,
    extractTextFromEpub,
    extractTextFromOffice,
    getBase64Async: async (blob) => {
        const buf = Buffer.from(await blob.arrayBuffer());
        const mime = blob.type || 'application/octet-stream';
        return `data:${mime};base64,${buf.toString('base64')}`;
    },
    getStringHash: () => 424242,
    humanFileSize: (n) => `${n} B`,
    saveBase64AsFile: jest.fn(async () => '/user/images/mock.png'),
    download: jest.fn(),
    getFileText: async (file) => await file.text(),
    convertImageFile: jest.fn(async (file) => file),
    convertTextToBase64: (text) => Buffer.from(String(text), 'utf8').toString('base64'),
    isSameFile: (a, b) => a === b,
    clamp: (v, min, max) => Math.min(Math.max(v, min), max),
}));

jest.unstable_mockModule('../public/scripts/extensions.js', () => ({
    extension_settings: { attachments: [], disabled_attachments: [], character_attachments: {} },
    renderExtensionTemplateAsync: jest.fn(async () => '<div></div>'),
    saveMetadataDebounced: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/popup.js', () => ({
    POPUP_RESULT: { AFFIRMATIVE: 1, NEGATIVE: 0 },
    POPUP_TYPE: { TEXT: 1, CONFIRM: 2 },
    Popup: class {},
    callGenericPopup,
}));

jest.unstable_mockModule('../public/scripts/scrapers.js', () => ({
    ScraperManager: class {},
}));

jest.unstable_mockModule('../public/scripts/dragdrop.js', () => ({
    DragAndDropHandler: class {},
}));

jest.unstable_mockModule('../public/scripts/templates.js', () => ({
    renderTemplateAsync: jest.fn(async () => ''),
}));

jest.unstable_mockModule('../public/scripts/i18n.js', () => ({
    t: (strings, ...values) => strings.reduce((acc, str, idx) => acc + str + (values[idx] ?? ''), ''),
}));

jest.unstable_mockModule('../public/scripts/RossAscends-mods.js', () => ({
    humanizedDateTime: () => '2026-12-25',
}));

jest.unstable_mockModule('../public/scripts/util/AccountStorage.js', () => ({
    accountStorage: { getItem: () => null, setItem: () => {} },
}));

jest.unstable_mockModule('../public/scripts/lib/image-zoom-pan.js', () => ({
    attachImageZoomPan: jest.fn(),
}));

jest.unstable_mockModule('../public/scripts/lib/image-lightbox.js', () => ({
    createZoomResetBadge: jest.fn(),
}));

/** @type {import('../public/scripts/chats.js')} */
let chatsMod;
/** @type {import('../src/endpoints/files.js')} */
let filesEndpointMod;

beforeAll(async () => {
    chatsMod = await import('../public/scripts/chats.js');
    filesEndpointMod = await import('../src/endpoints/files.js');
});

beforeEach(() => {
    jest.clearAllMocks();
    document.body.innerHTML = '';
});

function makeBinaryFile(bytes, name, type) {
    const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const file = new Blob([uint8], { type });
    Object.defineProperty(file, 'name', { value: name });
    // Ensure arrayBuffer() works reliably on slices under jsdom
    file.arrayBuffer = async () => uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
    file.slice = (start = 0, end = uint8.byteLength) => {
        const sliced = uint8.slice(start, end);
        return {
            arrayBuffer: async () => sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength),
        };
    };
    file.text = async () => new TextDecoder().decode(uint8);
    return file;
}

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
            expect(filesEndpointMod.validateFileUploadName(name)).toEqual({ error: false });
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
            expect(filesEndpointMod.validateFileUploadName(name).error).toBe(true);
        }
    });
});

describe('validateFile for native document whitelist', () => {
    test('accepts binary PDF and PPTX with empty or application/octet-stream MIME', async () => {
        const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]);
        const pptxBytes = Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x00, 0x00, 0x08]);

        const pdf = makeBinaryFile(pdfBytes, 'manual.pdf', 'application/pdf');
        const pptxEmptyMime = makeBinaryFile(pptxBytes, 'slides.pptx', '');
        const pptxOctet = makeBinaryFile(pptxBytes, 'deck.pptx', 'application/octet-stream');

        expect(await chatsMod.validateFile(/** @type {any} */ (pdf))).toBe(true);
        expect(await chatsMod.validateFile(/** @type {any} */ (pptxEmptyMime))).toBe(true);
        expect(await chatsMod.validateFile(/** @type {any} */ (pptxOctet))).toBe(true);
    });

    test('rejects unknown binary blobs containing NUL bytes', async () => {
        const zipBytes = Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x00, 0x00, 0x09]);
        const zipFile = makeBinaryFile(zipBytes, 'archive.zip', 'application/zip');

        expect(await chatsMod.validateFile(/** @type {any} */ (zipFile))).toBe(false);
        expect(toastr.error).toHaveBeenCalled();
    });

    test('keeps Data Bank text-oriented when allowNativeDocuments is false', async () => {
        const pptBytes = Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0x00, 0x00]);
        const pptFile = makeBinaryFile(pptBytes, 'legacy.ppt', 'application/octet-stream');

        expect(await chatsMod.validateFile(/** @type {any} */ (pptFile), { allowNativeDocuments: false })).toBe(false);
    });
});

describe('populateFileAttachment preserves original document bytes', () => {
    test('uploads original PDF and PPTX bytes without eager text conversion and persists mimeType + binary flag', async () => {
        const pdfBytes = Buffer.from('%PDF-1.7\x00binary-chart-bytes', 'binary');
        const pptxBytes = Buffer.from('PK\x03\x04\x00pptx-binary-bytes', 'binary');
        const txtBytes = Buffer.from('Plain text notes', 'utf8');

        const pdfFile = makeBinaryFile(pdfBytes, 'report.pdf', 'application/pdf');
        const pptxFile = makeBinaryFile(pptxBytes, 'deck.pptx', 'application/octet-stream');
        const txtFile = makeBinaryFile(txtBytes, 'notes.txt', 'text/plain');

        const input = document.createElement('input');
        input.id = 'file_form_input';
        input.type = 'file';
        Object.defineProperty(input, 'files', {
            value: [pdfFile, pptxFile, txtFile],
        });
        document.body.appendChild(input);

        const uploadPayloads = [];
        globalThis.fetch = jest.fn(async (url, init) => {
            if (url === '/api/files/upload') {
                const payload = JSON.parse(String(init.body));
                uploadPayloads.push(payload);
                return {
                    ok: true,
                    json: async () => ({ path: `/user/files/${payload.name}` }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const message = { extra: {} };
        await chatsMod.populateFileAttachment(/** @type {any} */ (message), 'file_form_input');

        expect(extractTextFromPDF).not.toHaveBeenCalled();
        expect(extractTextFromOffice).not.toHaveBeenCalled();

        expect(uploadPayloads).toHaveLength(3);
        expect(uploadPayloads[0].name).toMatch(/\.pdf$/);
        expect(uploadPayloads[0].data).toBe(pdfBytes.toString('base64'));
        expect(uploadPayloads[1].name).toMatch(/\.pptx$/);
        expect(uploadPayloads[1].data).toBe(pptxBytes.toString('base64'));
        expect(uploadPayloads[2].name).toMatch(/\.txt$/);
        expect(uploadPayloads[2].data).toBe(txtBytes.toString('base64'));

        expect(message.extra.files).toEqual([
            expect.objectContaining({
                url: `/user/files/${uploadPayloads[0].name}`,
                name: 'report.pdf',
                mimeType: 'application/pdf',
                binary: true,
            }),
            expect.objectContaining({
                url: `/user/files/${uploadPayloads[1].name}`,
                name: 'deck.pptx',
                mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                binary: true,
            }),
            expect.objectContaining({
                url: `/user/files/${uploadPayloads[2].name}`,
                name: 'notes.txt',
            }),
        ]);
        expect(message.extra.files[2].binary).toBeUndefined();
    });
});

describe('appendFileContent dual-path behavior', () => {
    test('skips binary documents when inlineNativeFiles is true while keeping legacy .txt files', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/user/files/legacy_1.txt') {
                return { ok: true, text: async () => 'Legacy pre-converted PDF text' };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        });

        const message = {
            extra: {
                files: [
                    { url: '/user/files/legacy_1.txt', name: 'old.pdf' },
                    { url: '/user/files/native_2.pdf', name: 'new.pdf', mimeType: 'application/pdf', binary: true },
                    {
                        url: '/user/files/native_3.pptx',
                        name: 'slides.pptx',
                        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                        binary: true,
                    },
                ],
            },
        };

        const out = await chatsMod.appendFileContent(
            /** @type {any} */ (message),
            'Summarize this.',
            { inlineNativeFiles: true },
        );

        expect(out).toBe('Legacy pre-converted PDF text\n\nSummarize this.');
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(extractTextFromPDF).not.toHaveBeenCalled();
    });

    test('extracts PDF on demand with caching when inlineNativeFiles is false and never injects raw PPTX bytes', async () => {
        const fetchedUrls = [];
        globalThis.fetch = jest.fn(async (url) => {
            fetchedUrls.push(url);
            return {
                ok: true,
                blob: async () => new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' }),
            };
        });

        const message = {
            extra: {
                files: [
                    {
                        url: '/user/files/报告 #1.pdf',
                        name: '报告 #1.pdf',
                        mimeType: 'application/pdf',
                        binary: true,
                    },
                    {
                        url: '/user/files/slides.pptx',
                        name: 'slides.pptx',
                        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                        binary: true,
                    },
                ],
            },
        };

        const first = await chatsMod.appendFileContent(
            /** @type {any} */ (message),
            'Read both.',
            { inlineNativeFiles: false, notifyUnextractable: true },
        );
        expect(first).toBe('Extracted PDF body text\n\nRead both.');
        expect(fetchedUrls).toEqual(['/user/files/%E6%8A%A5%E5%91%8A%20%231.pdf']);
        expect(extractTextFromPDF).toHaveBeenCalledTimes(1);
        expect(toastr.warning).toHaveBeenCalledTimes(1);

        // Second call hits in-memory cache without re-fetching or re-extracting PDF
        const second = await chatsMod.appendFileContent(
            /** @type {any} */ (message),
            'Read again.',
            { inlineNativeFiles: false },
        );
        expect(second).toBe('Extracted PDF body text\n\nRead again.');
        expect(extractTextFromPDF).toHaveBeenCalledTimes(1);
    });
});

describe('openFilePopup for binary vs text attachments', () => {
    test('opens PDF in new tab, downloads Office document cleanly, and uses modal for text files', async () => {
        const openSpy = jest.spyOn(window, 'open').mockReturnValue(/** @type {any} */ ({}));
        const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

        await chatsMod.openFilePopup({
            url: '/user/files/manual #1.pdf',
            name: 'manual #1.pdf',
            mimeType: 'application/pdf',
            binary: true,
        });
        expect(openSpy).toHaveBeenCalledWith('/user/files/manual%20%231.pdf', '_blank', 'noopener,noreferrer');
        expect(callGenericPopup).not.toHaveBeenCalled();

        await chatsMod.openFilePopup({
            url: '/user/files/deck 100%.pptx',
            name: 'deck 100%.pptx',
            mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            binary: true,
        });
        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(callGenericPopup).not.toHaveBeenCalled();

        globalThis.fetch = jest.fn(async () => ({ ok: true, text: async () => 'Hello text' }));
        await chatsMod.openFilePopup({
            url: '/user/files/legacy.txt',
            name: 'old.pdf',
        });
        expect(callGenericPopup).toHaveBeenCalledTimes(1);

        openSpy.mockRestore();
        clickSpy.mockRestore();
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
