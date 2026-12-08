// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

function parseUrlProtocol(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
        return null;
    }
    try {
        return new URL(rawUrl).protocol;
    } catch {
        return null;
    }
}

function isHttpUrl(rawUrl) {
    const protocol = parseUrlProtocol(rawUrl);
    return protocol === 'http:' || protocol === 'https:';
}

function isDownloadableMediaUrl(rawUrl) {
    const protocol = parseUrlProtocol(rawUrl);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'data:' || protocol === 'blob:';
}

function isCopyableLinkUrl(rawUrl) {
    const protocol = parseUrlProtocol(rawUrl);
    return protocol !== null && protocol !== 'javascript:';
}

/**
 * Builds an Electron Menu template for a `webContents` `context-menu` event,
 * returning an empty array when the clicked target should not open a menu
 * (such as blank page areas or DevTools pages).
 *
 * @param {object} params Electron `ContextMenuParams`
 * @param {object} strings Localized shell string table
 * @param {{
 *   copyImageAt: (x: number, y: number) => void,
 *   downloadURL: (url: string) => void,
 *   writeClipboardText: (text: string) => void,
 *   openExternal: (url: string) => void,
 *   replaceMisspelling?: (word: string) => void,
 *   undo: () => void,
 *   redo: () => void,
 *   cut: () => void,
 *   copy: () => void,
 *   paste: () => void,
 *   selectAll: () => void,
 * }} actions
 * @returns {Array<object>}
 */
export function buildContextMenuTemplate(params, strings, actions) {
    if (!params || String(params.pageURL || '').startsWith('devtools://')) {
        return [];
    }

    const sections = [];
    const editFlags = params.editFlags || {};
    const mediaFlags = params.mediaFlags || {};
    const srcUrl = typeof params.srcURL === 'string' ? params.srcURL : '';
    const linkUrl = typeof params.linkURL === 'string' ? params.linkURL : '';

    if (
        params.isEditable
        && params.misspelledWord
        && Array.isArray(params.dictionarySuggestions)
        && params.dictionarySuggestions.length > 0
        && typeof actions.replaceMisspelling === 'function'
    ) {
        sections.push(
            params.dictionarySuggestions.map((suggestion) => ({
                label: suggestion,
                enabled: true,
                click: () => actions.replaceMisspelling(suggestion),
            })),
        );
    }

    if (params.mediaType === 'image') {
        const imageItems = [
            {
                label: strings.contextMenuCopyImage,
                enabled: Boolean(params.hasImageContents),
                click: () => actions.copyImageAt(params.x, params.y),
            },
        ];
        if (isDownloadableMediaUrl(srcUrl)) {
            imageItems.push(
                {
                    label: strings.contextMenuSaveImageAs,
                    enabled: true,
                    click: () => actions.downloadURL(srcUrl),
                },
                {
                    label: strings.contextMenuCopyImageAddress,
                    enabled: true,
                    click: () => actions.writeClipboardText(srcUrl),
                },
            );
        }
        sections.push(imageItems);
    } else if (params.mediaType === 'audio' && isDownloadableMediaUrl(srcUrl)) {
        sections.push([
            {
                label: strings.contextMenuSaveAudioAs,
                enabled: mediaFlags.canSave !== false,
                click: () => actions.downloadURL(srcUrl),
            },
            {
                label: strings.contextMenuCopyAudioAddress,
                enabled: true,
                click: () => actions.writeClipboardText(srcUrl),
            },
        ]);
    } else if (params.mediaType === 'video' && isDownloadableMediaUrl(srcUrl)) {
        sections.push([
            {
                label: strings.contextMenuSaveVideoAs,
                enabled: mediaFlags.canSave !== false,
                click: () => actions.downloadURL(srcUrl),
            },
            {
                label: strings.contextMenuCopyVideoAddress,
                enabled: true,
                click: () => actions.writeClipboardText(srcUrl),
            },
        ]);
    }

    if (isCopyableLinkUrl(linkUrl)) {
        const linkItems = [];
        if (isHttpUrl(linkUrl)) {
            linkItems.push({
                label: strings.contextMenuOpenLinkInBrowser,
                enabled: true,
                click: () => actions.openExternal(linkUrl),
            });
        }
        linkItems.push({
            label: strings.contextMenuCopyLinkAddress,
            enabled: true,
            click: () => actions.writeClipboardText(linkUrl),
        });
        sections.push(linkItems);
    }

    if (params.isEditable) {
        sections.push(
            [
                {
                    label: strings.contextMenuUndo,
                    enabled: Boolean(editFlags.canUndo),
                    click: () => actions.undo(),
                },
                {
                    label: strings.contextMenuRedo,
                    enabled: Boolean(editFlags.canRedo),
                    click: () => actions.redo(),
                },
            ],
            [
                {
                    label: strings.contextMenuCut,
                    enabled: Boolean(editFlags.canCut),
                    click: () => actions.cut(),
                },
                {
                    label: strings.contextMenuCopy,
                    enabled: Boolean(editFlags.canCopy),
                    click: () => actions.copy(),
                },
                {
                    label: strings.contextMenuPaste,
                    enabled: Boolean(editFlags.canPaste),
                    click: () => actions.paste(),
                },
            ],
            [
                {
                    label: strings.contextMenuSelectAll,
                    enabled: Boolean(editFlags.canSelectAll),
                    click: () => actions.selectAll(),
                },
            ],
        );
    } else if (String(params.selectionText ?? '').length > 0 && editFlags.canCopy !== false) {
        sections.push([
            {
                label: strings.contextMenuCopy,
                enabled: true,
                click: () => actions.copy(),
            },
        ]);
    }

    const template = [];
    for (const section of sections) {
        if (section.length === 0) {
            continue;
        }
        if (template.length > 0) {
            template.push({ type: 'separator' });
        }
        template.push(...section);
    }
    return template;
}
