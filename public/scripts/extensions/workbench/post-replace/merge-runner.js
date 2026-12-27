// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Lazy-loaded runner for the post-card-replace worldbook merge action.

import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { i18n, i18nFormat } from '../i18n.js';
import { buildPostReplaceStagingBundle } from './seed.js';

function notifySuccess(message) {
    if (typeof globalThis.toastr !== 'undefined') {
        globalThis.toastr.success(String(message || ''));
    }
}

function notifyWarning(message) {
    if (typeof globalThis.toastr !== 'undefined') {
        globalThis.toastr.warning(String(message || ''));
    }
}

function notifyError(message) {
    if (typeof globalThis.toastr !== 'undefined') {
        globalThis.toastr.error(String(message || ''));
    }
}

function worldBookExists(context, name) {
    const trimmed = String(name || '').trim();
    if (!trimmed) return false;
    const names = typeof context?.getWorldInfoNames === 'function' ? context.getWorldInfoNames() : null;
    return Array.isArray(names) && names.some(n => String(n || '').trim() === trimmed);
}

function makePostReplaceSessionId() {
    return `post_replace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

async function writeScratchFile(context, { sessionId, tabId, path, content }) {
    if (typeof globalThis.fetch !== 'function') {
        throw new Error('fetch is unavailable for /api/ai/vfs/write');
    }
    const baseHeaders = typeof context?.getRequestHeaders === 'function' ? context.getRequestHeaders() : {};
    const headers = { 'Content-Type': 'application/json', ...baseHeaders };
    const response = await globalThis.fetch('/api/ai/vfs/write', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            sessionId,
            ...(tabId ? { tabId } : {}),
            path,
            content,
        }),
    });
    if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
            const parsed = await response.json();
            detail = parsed?.message || parsed?.error || detail;
        } catch {
            // keep HTTP status detail
        }
        throw new Error(`Failed to stage ${path}: ${detail}`);
    }
}

export async function runPostReplaceMerge(detail, { getContext, recordHistory = null }) {
    const context = getContext();
    const nextCharacter = detail?.character && typeof detail.character === 'object' ? detail.character : null;
    const avatar = String(nextCharacter?.avatar || '').trim();
    if (!avatar) {
        throw new Error('post-replace merge action: character avatar is unavailable');
    }
    const characters = Array.isArray(context?.characters) ? context.characters : [];
    let chid = Number.isInteger(detail?.characterId) ? detail.characterId : -1;
    if (chid < 0 || String(characters[chid]?.avatar || '').trim() !== avatar) {
        chid = characters.findIndex(c => String(c?.avatar || '').trim() === avatar);
    }
    if (chid < 0) {
        throw new Error('post-replace merge action: replaced character not found in characters list');
    }
    const targetCharacter = characters[chid];

    const wb = getWorkbenchApi(context);
    if (typeof wb?.open !== 'function') {
        notifyError(i18n('Workbench is unavailable.'));
        throw new Error('post-replace merge action: Workbench is unavailable');
    }

    const previousLorebookSnapshot = detail?.previousLorebookSnapshot && typeof detail.previousLorebookSnapshot === 'object'
        ? detail.previousLorebookSnapshot
        : null;
    const previousBookName = String(
        previousLorebookSnapshot?.bookName
        || detail?.previousCharacter?.data?.extensions?.world
        || '',
    ).trim();
    const hasNewEmbeddedBook = Boolean(
        nextCharacter?.data?.character_book
        && Array.isArray(nextCharacter.data.character_book.entries)
        && nextCharacter.data.character_book.entries.length > 0,
    );

    const newEmbeddedBookName = String(nextCharacter?.data?.character_book?.name || '').trim();
    const newBindingTarget = String(nextCharacter?.data?.extensions?.world || '').trim();
    const effectiveNewBookName = newEmbeddedBookName || newBindingTarget;
    const shouldMaterializeNewBook = hasNewEmbeddedBook
        && effectiveNewBookName
        && effectiveNewBookName !== previousBookName
        && !worldBookExists(context, effectiveNewBookName);

    let materializedBookName = '';
    let ownership = null;
    if (shouldMaterializeNewBook) {
        const importEmbeddedBook = context?.importEmbeddedBookForCharacter;
        if (typeof importEmbeddedBook !== 'function') {
            throw new Error('importEmbeddedBookForCharacter is unavailable');
        }
        const outcome = await importEmbeddedBook(chid, nextCharacter, { captureOwnership: true });
        if (!outcome?.imported) {
            throw new Error(i18n('The embedded world book import could not be confirmed. Reopen the character and retry.'));
        }
        if (!outcome.bound) return;
        materializedBookName = outcome.bookName;
        ownership = outcome.ownership;
    }

    const undoMaterializedImport = materializedBookName
        ? async () => {
            let restored = false;
            try {
                const current = getContext();
                const targetId = Array.isArray(current?.characters) ? current.characters.indexOf(targetCharacter) : -1;
                if (targetId < 0 || !ownership?.isCurrent?.()) {
                    notifyWarning(i18nFormat('Cleanup stopped for imported world book: ${0}. Its binding or source changed.', materializedBookName));
                    return;
                }
                await current.rebindPreviousPrimaryBook(targetId, previousBookName, targetCharacter, { ownership });
                restored = true;
                const deleted = await current.deleteWorldBook(materializedBookName, {
                    expectedVersion: ownership.world?.version,
                    onlyIfUnbound: true,
                });
                if (!deleted) {
                    throw new Error(i18nFormat('Could not delete imported world book: ${0}', materializedBookName));
                }
                notifySuccess(i18nFormat('Restored previous world book: ${0}', previousBookName || i18n('(none)')));
            } catch (err) {
                if (restored && err?.resourceState === 'present' && ['world_changed', 'world_in_use'].includes(err.code)) {
                    notifyWarning(i18nFormat('Previous binding restored: ${0}. Imported world book retained: ${1}.', previousBookName || i18n('(none)'), materializedBookName));
                    return;
                }
                console.error('[workbench/post-replace] rollback failed', err);
                notifyError(i18nFormat('Rollback failed: ${0}', err?.message || err));
                throw err;
            }
        }
        : null;

    const sessionId = makePostReplaceSessionId();
    const tabId = String(context?.aiBridge?.getTabId?.() || '').trim();
    try {
        const bundle = await buildPostReplaceStagingBundle(context, detail);
        for (const file of bundle.files) {
            await writeScratchFile(context, {
                sessionId,
                tabId,
                path: file.path,
                content: file.content,
            });
        }

        const opened = await wb.open({
            page: 'ask',
            ws: 'world',
            sessionId,
            newSession: true,
            seedPrompt: bundle.prompt,
            autoSend: true,
            chrome: 'focused',
            returnTo: {
                label: i18n('Back to character card'),
                drawerIconId: 'rightNavDrawerIcon',
            },
        });
        if (!opened) {
            if (undoMaterializedImport) {
                await undoMaterializedImport();
            }
            return;
        }

        if (undoMaterializedImport && typeof recordHistory === 'function') {
            await recordHistory({
                ws: 'world',
                title: i18nFormat('Imported replacement world book · ${0}', materializedBookName),
                lines: [
                    i18nFormat('Primary world book: ${0} → ${1}', previousBookName || i18n('(none)'), materializedBookName),
                ],
                from: i18n('Card replacement'),
                undo: undoMaterializedImport,
            });
        }
    } catch (err) {
        if (undoMaterializedImport) {
            await undoMaterializedImport().catch(() => { /* primary error takes precedence */ });
        }
        throw err;
    }
}
