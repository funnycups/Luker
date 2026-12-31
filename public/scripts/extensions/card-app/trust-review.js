// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

/**
 * Informed-consent review popup for untrusted CardApps.
 *
 * Displays a security notice, character and entry file metadata, and a
 * collapsible file list whose source contents are fetched lazily on demand
 * when the user expands a file item.
 */

import { escapeHtml as esc } from '../../lib/html-escape.js';
import { i18n as t, i18nFormat as tFormat } from './i18n.js';

function countLines(text) {
    if (!text) return 0;
    return text.split('\n').length;
}

function orderFilesForReview(files, entry) {
    const normalizedEntry = String(entry || 'index.js').replace(/^\.\//, '');
    return [...files].sort((a, b) => {
        const aIsEntry = a.path === normalizedEntry ? 0 : 1;
        const bIsEntry = b.path === normalizedEntry ? 0 : 1;
        if (aIsEntry !== bIsEntry) return aIsEntry - bIsEntry;
        return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0);
    });
}

function renderLoadedFileBodyHtml(file) {
    if (file.isBinary) {
        return `<div class="card-app-trust-empty">${esc(tFormat('Binary file (${0} bytes, preview unavailable)', file.size))}</div>`;
    }
    if (!file.text) {
        return `<div class="card-app-trust-empty">${esc(t('(Empty file)'))}</div>`;
    }
    return `<pre class="monospace card-app-trust-pre"><code>${esc(file.text)}</code></pre>`;
}

function formatFileMetaText(file, hasLoadedPreview) {
    const size = Number.isFinite(file?.size) ? file.size : 0;
    if (!hasLoadedPreview || file.isBinary) {
        return tFormat('${0} bytes', size);
    }
    return `${tFormat('${0} lines', countLines(file.text))} · ${tFormat('${0} bytes', size)}`;
}

function buildFileItemHtml(file, normalizedEntry) {
    const isEntry = file.path === normalizedEntry;
    const entryBadge = isEntry
        ? `<span class="card-app-trust-badge">${esc(t('Entry'))}</span>`
        : '';
    const hasPreloaded = typeof file.isBinary === 'boolean' || typeof file.text === 'string';
    const metaText = formatFileMetaText(file, hasPreloaded);
    const bodyHtml = hasPreloaded
        ? renderLoadedFileBodyHtml(file)
        : `<div class="card-app-trust-empty">${esc(t('Loading...'))}</div>`;

    return `
        <details class="card-app-trust-file" data-card-app-file-path="${esc(file.path)}"${hasPreloaded ? ' data-card-app-file-loaded="true"' : ''}>
            <summary class="card-app-trust-file-summary">
                <span class="card-app-trust-file-name">
                    <code>${esc(file.path)}</code>
                    ${entryBadge}
                </span>
                <span class="card-app-trust-file-meta">${esc(metaText)}</span>
            </summary>
            <div class="card-app-trust-file-body">${bodyHtml}</div>
        </details>
    `;
}

function buildTrustReviewHtml({ characterName, entry, files }) {
    const normalizedEntry = String(entry || 'index.js').replace(/^\.\//, '');
    const orderedFiles = orderFilesForReview(files, normalizedEntry);
    const title = t('Untrusted CardApp');
    const warning = t('This character card includes a custom CardApp that runs JavaScript with full access to your Luker session. Only enable it if you trust the source of this card.');

    const filesHtml = orderedFiles.length > 0
        ? orderedFiles.map(file => buildFileItemHtml(file, normalizedEntry)).join('')
        : `<div class="card-app-trust-empty">${esc(t('No CardApp files found on disk.'))}</div>`;

    const toggleAllBtn = orderedFiles.length > 0
        ? `<button type="button" class="menu_button card-app-trust-toggle-all" data-card-app-trust-toggle="expand">${esc(t('Expand all'))}</button>`
        : '';

    return `
<div class="card-app-trust-review">
    <h3 class="card-app-trust-title">${esc(title)}</h3>
    <div class="card-app-trust-warning">${esc(warning)}</div>
    <div class="card-app-trust-meta">
        <span>${esc(tFormat('Character: ${0}', characterName))}</span>
        <span>${esc(tFormat('Entry: ${0}', normalizedEntry))}</span>
    </div>
    <div class="card-app-trust-files-header">
        <strong>${esc(tFormat('Source files (${0})', orderedFiles.length))}</strong>
        ${toggleAllBtn}
    </div>
    <div class="card-app-trust-file-list">${filesHtml}</div>
</div>
    `;
}

function wireTrustReviewInteractions(dialogEl, readFile) {
    if (!dialogEl) return;
    const inflightByDetails = new WeakMap();

    const ensureFileLoaded = (detailsEl) => {
        if (!detailsEl || !detailsEl.open) return;
        if (detailsEl.getAttribute('data-card-app-file-loaded') === 'true') return;
        if (typeof readFile !== 'function') return;
        if (inflightByDetails.has(detailsEl)) return;

        const filePath = detailsEl.getAttribute('data-card-app-file-path') || '';
        if (!filePath) return;

        const bodyEl = detailsEl.querySelector('.card-app-trust-file-body');
        const metaEl = detailsEl.querySelector('.card-app-trust-file-meta');
        if (bodyEl) {
            bodyEl.innerHTML = `<div class="card-app-trust-empty">${esc(t('Loading...'))}</div>`;
        }

        const task = Promise.resolve()
            .then(() => readFile(filePath))
            .then((loaded) => {
                const file = loaded && typeof loaded === 'object' ? loaded : { size: 0, isBinary: false, text: '' };
                if (metaEl) {
                    metaEl.textContent = formatFileMetaText(file, true);
                }
                if (bodyEl) {
                    bodyEl.innerHTML = renderLoadedFileBodyHtml(file);
                }
                detailsEl.setAttribute('data-card-app-file-loaded', 'true');
            })
            .catch((err) => {
                if (bodyEl) {
                    bodyEl.innerHTML = `<div class="card-app-trust-empty">${esc(tFormat('Error: ${0}', String(err?.message || err)))}</div>`;
                }
            })
            .finally(() => {
                inflightByDetails.delete(detailsEl);
            });

        inflightByDetails.set(detailsEl, task);
    };

    const items = dialogEl.querySelectorAll('details.card-app-trust-file');
    for (const item of items) {
        item.addEventListener('toggle', () => {
            if (item.open) {
                ensureFileLoaded(item);
            }
        });
    }

    const toggleBtn = dialogEl.querySelector('[data-card-app-trust-toggle]');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            const shouldExpand = toggleBtn.getAttribute('data-card-app-trust-toggle') === 'expand';
            for (const item of items) {
                item.open = shouldExpand;
                if (shouldExpand) {
                    ensureFileLoaded(item);
                }
            }
            toggleBtn.setAttribute('data-card-app-trust-toggle', shouldExpand ? 'collapse' : 'expand');
            toggleBtn.textContent = shouldExpand ? t('Collapse all') : t('Expand all');
        });
    }
}

/**
 * Show the CardApp trust confirmation dialog.
 *
 * Returns `true` only when the user explicitly clicks "Trust & Run". Any other
 * dismissal (Not now, Escape, close button, or missing popup host) returns `false`.
 *
 * @param {object} opts
 * @param {object} opts.context Luker runtime context
 * @param {string} opts.characterName Display name of the character
 * @param {string} opts.entry Configured CardApp entry file path
 * @param {Array<{ path: string, size?: number, isBinary?: boolean, text?: string | null }>} opts.files
 * @param {(filePath: string) => Promise<{ size: number, isBinary: boolean, text: string | null }>} [opts.readFile]
 * @param {(popup: object) => void} [opts.onPopupCreated]
 * @param {(popup: object) => void} [opts.onPopupClosed]
 * @returns {Promise<boolean>}
 */
export async function promptCardAppTrust({
    context,
    characterName,
    entry,
    files,
    readFile,
    onPopupCreated,
    onPopupClosed,
}) {
    const Popup = context?.Popup;
    const POPUP_TYPE = context?.POPUP_TYPE;
    const POPUP_RESULT = context?.POPUP_RESULT;
    const affirmative = POPUP_RESULT?.AFFIRMATIVE ?? 1;
    const negative = POPUP_RESULT?.NEGATIVE ?? 0;

    const html = buildTrustReviewHtml({
        characterName,
        entry,
        files: Array.isArray(files) ? files : [],
    });

    if (typeof Popup === 'function' && POPUP_TYPE) {
        let popup = null;
        popup = new Popup(html, POPUP_TYPE.CONFIRM, '', {
            okButton: t('Trust & Run'),
            cancelButton: t('Not now'),
            defaultResult: negative,
            wide: true,
            allowVerticalScrolling: true,
            onOpen: (instance) => {
                wireTrustReviewInteractions(instance?.dlg, readFile);
            },
        });
        onPopupCreated?.(popup);
        try {
            const result = await popup.show();
            return result === affirmative;
        } finally {
            onPopupClosed?.(popup);
        }
    }

    if (typeof context?.callGenericPopup === 'function' && POPUP_TYPE) {
        const result = await context.callGenericPopup(html, POPUP_TYPE.CONFIRM, '', {
            okButton: t('Trust & Run'),
            cancelButton: t('Not now'),
            defaultResult: negative,
            wide: true,
            allowVerticalScrolling: true,
            onOpen: (instance) => {
                wireTrustReviewInteractions(instance?.dlg, readFile);
            },
        });
        return result === affirmative;
    }

    return false;
}
