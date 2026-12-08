// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

import { describe, expect, jest, test } from '@jest/globals';
import { buildContextMenuTemplate } from '../desktop-app/context-menu.js';

const STRINGS = {
    contextMenuCopyImage: 'Copy Image',
    contextMenuSaveImageAs: 'Save Image As…',
    contextMenuCopyImageAddress: 'Copy Image Address',
    contextMenuSaveAudioAs: 'Save Audio As…',
    contextMenuCopyAudioAddress: 'Copy Audio Address',
    contextMenuSaveVideoAs: 'Save Video As…',
    contextMenuCopyVideoAddress: 'Copy Video Address',
    contextMenuOpenLinkInBrowser: 'Open Link in Browser',
    contextMenuCopyLinkAddress: 'Copy Link Address',
    contextMenuUndo: 'Undo',
    contextMenuRedo: 'Redo',
    contextMenuCut: 'Cut',
    contextMenuCopy: 'Copy',
    contextMenuPaste: 'Paste',
    contextMenuSelectAll: 'Select All',
};

function createActions() {
    return {
        copyImageAt: jest.fn(),
        downloadURL: jest.fn(),
        writeClipboardText: jest.fn(),
        openExternal: jest.fn(),
        replaceMisspelling: jest.fn(),
        undo: jest.fn(),
        redo: jest.fn(),
        cut: jest.fn(),
        copy: jest.fn(),
        paste: jest.fn(),
        selectAll: jest.fn(),
    };
}

function makeParams(overrides = {}) {
    return {
        x: 120,
        y: 240,
        pageURL: 'http://127.0.0.1:8000/',
        linkURL: '',
        srcURL: '',
        mediaType: 'none',
        hasImageContents: false,
        isEditable: false,
        selectionText: '',
        misspelledWord: '',
        dictionarySuggestions: [],
        mediaFlags: {
            canSave: true,
        },
        editFlags: {
            canUndo: false,
            canRedo: false,
            canCut: false,
            canCopy: false,
            canPaste: false,
            canSelectAll: false,
        },
        ...overrides,
    };
}

describe('desktop context menu template', () => {
    test('returns an empty template on blank page areas', () => {
        const template = buildContextMenuTemplate(makeParams(), STRINGS, createActions());
        expect(template).toEqual([]);
    });

    test('returns an empty template on DevTools pages', () => {
        const template = buildContextMenuTemplate(
            makeParams({
                pageURL: 'devtools://devtools/bundled/inspector.html',
                isEditable: true,
                selectionText: 'inspect',
                editFlags: { canCopy: true, canPaste: true },
            }),
            STRINGS,
            createActions(),
        );
        expect(template).toEqual([]);
    });

    test('builds copy, save, and copy-address actions for loaded images', () => {
        const actions = createActions();
        const template = buildContextMenuTemplate(
            makeParams({
                x: 42,
                y: 84,
                mediaType: 'image',
                hasImageContents: true,
                srcURL: 'http://127.0.0.1:8000/user/images/scene.png',
            }),
            STRINGS,
            actions,
        );

        expect(template.map(item => item.label)).toEqual([
            'Copy Image',
            'Save Image As…',
            'Copy Image Address',
        ]);
        expect(template[0].enabled).toBe(true);

        template[0].click();
        template[1].click();
        template[2].click();

        expect(actions.copyImageAt).toHaveBeenCalledWith(42, 84);
        expect(actions.downloadURL).toHaveBeenCalledWith('http://127.0.0.1:8000/user/images/scene.png');
        expect(actions.writeClipboardText).toHaveBeenCalledWith('http://127.0.0.1:8000/user/images/scene.png');
    });

    test('disables Copy Image when an image has no loaded contents', () => {
        const actions = createActions();
        const template = buildContextMenuTemplate(
            makeParams({
                mediaType: 'image',
                hasImageContents: false,
                srcURL: 'https://example.com/broken.png',
            }),
            STRINGS,
            actions,
        );

        expect(template.map(item => ({ label: item.label, enabled: item.enabled }))).toEqual([
            { label: 'Copy Image', enabled: false },
            { label: 'Save Image As…', enabled: true },
            { label: 'Copy Image Address', enabled: true },
        ]);
    });

    test('allows saving and copying address for data and blob image URLs but skips file URLs', () => {
        for (const srcURL of ['data:image/png;base64,AAAA', 'blob:http://127.0.0.1:8000/abc-123']) {
            const template = buildContextMenuTemplate(
                makeParams({
                    mediaType: 'image',
                    hasImageContents: true,
                    srcURL,
                }),
                STRINGS,
                createActions(),
            );
            expect(template.map(item => item.label)).toEqual([
                'Copy Image',
                'Save Image As…',
                'Copy Image Address',
            ]);
        }

        const fileImageTemplate = buildContextMenuTemplate(
            makeParams({
                mediaType: 'image',
                hasImageContents: true,
                srcURL: 'file:///Applications/Luker.app/icon.png',
            }),
            STRINGS,
            createActions(),
        );
        expect(fileImageTemplate.map(item => item.label)).toEqual(['Copy Image']);
    });

    test('builds save and copy-address actions for audio and video elements', () => {
        const audioActions = createActions();
        const audioTemplate = buildContextMenuTemplate(
            makeParams({
                mediaType: 'audio',
                srcURL: 'http://127.0.0.1:8000/sounds/voice.mp3',
                mediaFlags: { canSave: true },
            }),
            STRINGS,
            audioActions,
        );
        expect(audioTemplate.map(item => item.label)).toEqual([
            'Save Audio As…',
            'Copy Audio Address',
        ]);
        audioTemplate[0].click();
        audioTemplate[1].click();
        expect(audioActions.downloadURL).toHaveBeenCalledWith('http://127.0.0.1:8000/sounds/voice.mp3');
        expect(audioActions.writeClipboardText).toHaveBeenCalledWith('http://127.0.0.1:8000/sounds/voice.mp3');

        const videoActions = createActions();
        const videoTemplate = buildContextMenuTemplate(
            makeParams({
                mediaType: 'video',
                srcURL: 'http://127.0.0.1:8000/user/videos/clip.mp4',
                mediaFlags: { canSave: false },
            }),
            STRINGS,
            videoActions,
        );
        expect(videoTemplate.map(item => ({ label: item.label, enabled: item.enabled }))).toEqual([
            { label: 'Save Video As…', enabled: false },
            { label: 'Copy Video Address', enabled: true },
        ]);
    });

    test('omits audio and video items when no downloadable source URL exists', () => {
        const template = buildContextMenuTemplate(
            makeParams({
                mediaType: 'video',
                srcURL: '',
            }),
            STRINGS,
            createActions(),
        );
        expect(template).toEqual([]);
    });

    test('builds open-in-browser and copy-address actions for HTTP links and skips open for non-HTTP links', () => {
        const actions = createActions();
        const httpTemplate = buildContextMenuTemplate(
            makeParams({
                linkURL: 'https://luker.cups.moe/docs',
            }),
            STRINGS,
            actions,
        );
        expect(httpTemplate.map(item => item.label)).toEqual([
            'Open Link in Browser',
            'Copy Link Address',
        ]);
        httpTemplate[0].click();
        httpTemplate[1].click();
        expect(actions.openExternal).toHaveBeenCalledWith('https://luker.cups.moe/docs');
        expect(actions.writeClipboardText).toHaveBeenCalledWith('https://luker.cups.moe/docs');

        const mailtoTemplate = buildContextMenuTemplate(
            makeParams({ linkURL: 'mailto:support@cups.moe' }),
            STRINGS,
            createActions(),
        );
        expect(mailtoTemplate.map(item => item.label)).toEqual(['Copy Link Address']);

        const jsTemplate = buildContextMenuTemplate(
            makeParams({ linkURL: 'javascript:void(0)' }),
            STRINGS,
            createActions(),
        );
        expect(jsTemplate).toEqual([]);
    });

    test('builds editing actions with editFlags and spelling suggestions for editable fields', () => {
        const actions = createActions();
        const template = buildContextMenuTemplate(
            makeParams({
                isEditable: true,
                selectionText: 'teh',
                misspelledWord: 'teh',
                dictionarySuggestions: ['the', 'ten'],
                editFlags: {
                    canUndo: true,
                    canRedo: false,
                    canCut: true,
                    canCopy: true,
                    canPaste: true,
                    canSelectAll: true,
                },
            }),
            STRINGS,
            actions,
        );

        expect(template.map(item => item.type || `${item.label}:${item.enabled}`)).toEqual([
            'the:true',
            'ten:true',
            'separator',
            'Undo:true',
            'Redo:false',
            'separator',
            'Cut:true',
            'Copy:true',
            'Paste:true',
            'separator',
            'Select All:true',
        ]);

        template[0].click();
        template[3].click();
        template[6].click();
        template[7].click();
        template[8].click();
        template[10].click();

        expect(actions.replaceMisspelling).toHaveBeenCalledWith('the');
        expect(actions.undo).toHaveBeenCalledTimes(1);
        expect(actions.cut).toHaveBeenCalledTimes(1);
        expect(actions.copy).toHaveBeenCalledTimes(1);
        expect(actions.paste).toHaveBeenCalledTimes(1);
        expect(actions.selectAll).toHaveBeenCalledTimes(1);
    });

    test('builds Copy for non-editable text selections', () => {
        const actions = createActions();
        const template = buildContextMenuTemplate(
            makeParams({
                selectionText: 'selected line',
                editFlags: { canCopy: true },
            }),
            STRINGS,
            actions,
        );
        expect(template.map(item => item.label)).toEqual(['Copy']);
        template[0].click();
        expect(actions.copy).toHaveBeenCalledTimes(1);

        const uncopyable = buildContextMenuTemplate(
            makeParams({
                selectionText: 'selected line',
                editFlags: { canCopy: false },
            }),
            STRINGS,
            actions,
        );
        expect(uncopyable).toEqual([]);
    });

    test('separates combined media and link sections cleanly without duplicate or edge separators', () => {
        const template = buildContextMenuTemplate(
            makeParams({
                mediaType: 'image',
                hasImageContents: true,
                srcURL: 'http://127.0.0.1:8000/characters/alice.png',
                linkURL: 'https://example.com/alice',
                selectionText: 'Alice',
                editFlags: { canCopy: true },
            }),
            STRINGS,
            createActions(),
        );

        expect(template.map(item => item.type || item.label)).toEqual([
            'Copy Image',
            'Save Image As…',
            'Copy Image Address',
            'separator',
            'Open Link in Browser',
            'Copy Link Address',
            'separator',
            'Copy',
        ]);
    });
});
