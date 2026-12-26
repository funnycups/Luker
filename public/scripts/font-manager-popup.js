/**
 * Manage Fonts popup UI for uploading local fonts, importing sanitized online fonts,
 * renaming display names, and removing healthy or broken custom font entries.
 */

import { t, translate } from './i18n.js';
import { Popup, POPUP_TYPE } from './popup.js';
import {
    deleteUserFont,
    getUserFonts,
    importRemoteFont,
    loadUserFonts,
    onUserFontsChanged,
    renameUserFont,
    uploadUserFont,
} from './font-library.js';

function formatByteSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num >= 1024 * 1024) {
        return `${(num / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (num >= 1024) {
        return `${Math.round(num / 1024)} KB`;
    }
    return `${num} B`;
}

function buildSourceMetaText(entry) {
    if (entry.source === 'local') {
        const parts = [translate('Local'), String(entry.format || '').toUpperCase()];
        const sizeLabel = formatByteSize(entry.sizeBytes);
        if (sizeLabel) parts.push(sizeLabel);
        return parts.filter(Boolean).join(' · ');
    }
    if (entry.source === 'remote-css') {
        const count = Array.isArray(entry.faces) ? entry.faces.length : 0;
        return `${translate('Online')} · ${t`${count} subsets`}`;
    }
    if (entry.source === 'remote-file') {
        const fmt = entry.faces?.[0]?.src?.[0]?.format || '';
        return [translate('Online'), fmt ? fmt.toUpperCase() : ''].filter(Boolean).join(' · ');
    }
    return translate('Unknown source');
}

/**
 * Opens the Manage Fonts popup dialog.
 * @returns {Promise<void>}
 */
export async function openFontManagerPopup() {
    const root = document.createElement('div');
    root.className = 'luker-font-manager';

    const titleEl = document.createElement('h3');
    titleEl.className = 'luker-font-manager-title';
    titleEl.textContent = translate('Manage Fonts');
    root.appendChild(titleEl);

    const feedbackEl = document.createElement('div');
    feedbackEl.className = 'luker-font-manager-feedback';
    feedbackEl.setAttribute('role', 'status');
    feedbackEl.setAttribute('aria-live', 'polite');
    feedbackEl.hidden = true;
    root.appendChild(feedbackEl);

    const showFeedback = (message, status = 'info') => {
        if (!message) {
            feedbackEl.hidden = true;
            feedbackEl.textContent = '';
            delete feedbackEl.dataset.status;
            return;
        }
        feedbackEl.hidden = false;
        feedbackEl.dataset.status = status;
        feedbackEl.textContent = message;
    };

    // 1. Local upload card
    const uploadCard = document.createElement('section');
    uploadCard.className = 'luker-font-manager-card';

    const uploadHeading = document.createElement('div');
    uploadHeading.className = 'luker-font-manager-card-title';
    uploadHeading.textContent = translate('Upload Font File');

    const uploadHint = document.createElement('div');
    uploadHint.className = 'luker-font-manager-card-desc';
    uploadHint.textContent = translate('Supports WOFF2, WOFF, TTF, and OTF files. Synced across devices.');

    const uploadRow = document.createElement('div');
    uploadRow.className = 'luker-font-manager-form-row';

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.woff2,.woff,.ttf,.otf';
    fileInput.className = 'luker-font-manager-file-input';
    fileInput.setAttribute('aria-label', translate('Choose font file'));

    const uploadNameInput = document.createElement('input');
    uploadNameInput.type = 'text';
    uploadNameInput.className = 'text_pole margin0 flex1';
    uploadNameInput.placeholder = translate('Display name (optional)');
    uploadNameInput.autocomplete = 'off';

    const uploadBtn = document.createElement('button');
    uploadBtn.type = 'button';
    uploadBtn.className = 'menu_button menu_button_icon margin0';
    uploadBtn.textContent = translate('Upload');

    uploadRow.append(fileInput, uploadNameInput, uploadBtn);
    uploadCard.append(uploadHeading, uploadHint, uploadRow);
    root.appendChild(uploadCard);

    // 2. Online font URL card
    const onlineCard = document.createElement('section');
    onlineCard.className = 'luker-font-manager-card';

    const onlineHeading = document.createElement('div');
    onlineHeading.className = 'luker-font-manager-card-title';
    onlineHeading.textContent = translate('Add Online Font');

    const onlineHint = document.createElement('div');
    onlineHint.className = 'luker-font-manager-card-desc';
    onlineHint.textContent = translate('Paste a Google Fonts or webfont CSS URL, or a direct font file link. Only @font-face rules are imported.');

    const onlineRow = document.createElement('div');
    onlineRow.className = 'luker-font-manager-form-row';

    const urlInput = document.createElement('input');
    urlInput.type = 'url';
    urlInput.className = 'text_pole margin0 flex2';
    urlInput.placeholder = 'https://fonts.googleapis.com/css2?family=...';
    urlInput.autocomplete = 'off';
    urlInput.spellcheck = false;

    const onlineNameInput = document.createElement('input');
    onlineNameInput.type = 'text';
    onlineNameInput.className = 'text_pole margin0 flex1';
    onlineNameInput.placeholder = translate('Display name (optional)');
    onlineNameInput.autocomplete = 'off';

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'menu_button menu_button_icon margin0';
    importBtn.textContent = translate('Import');

    onlineRow.append(urlInput, onlineNameInput, importBtn);
    onlineCard.append(onlineHeading, onlineHint, onlineRow);
    root.appendChild(onlineCard);

    // 3. Installed fonts list
    const listCard = document.createElement('section');
    listCard.className = 'luker-font-manager-card';

    const listHeading = document.createElement('div');
    listHeading.className = 'luker-font-manager-card-title';
    listHeading.textContent = translate('Custom Fonts');

    const listContainer = document.createElement('div');
    listContainer.className = 'luker-font-manager-list';

    listCard.append(listHeading, listContainer);
    root.appendChild(listCard);

    const renderList = (fonts) => {
        listContainer.replaceChildren();
        if (!Array.isArray(fonts) || fonts.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'luker-font-manager-empty';
            empty.textContent = translate('No custom fonts added yet.');
            listContainer.appendChild(empty);
            return;
        }

        for (const entry of fonts) {
            const item = document.createElement('div');
            item.className = 'luker-font-manager-item';
            if (!entry.valid) {
                item.classList.add('is-invalid');
            }

            const info = document.createElement('div');
            info.className = 'luker-font-manager-item-info';

            const head = document.createElement('div');
            head.className = 'luker-font-manager-item-head';

            const nameEl = document.createElement('span');
            nameEl.className = 'luker-font-manager-item-name';
            nameEl.textContent = entry.name || entry.id;

            const badge = document.createElement('span');
            badge.className = 'luker-font-manager-item-badge';
            badge.textContent = entry.valid ? buildSourceMetaText(entry) : translate('Broken');

            head.append(nameEl, badge);
            info.appendChild(head);

            if (entry.valid) {
                const sample = document.createElement('div');
                sample.className = 'luker-font-manager-sample';
                sample.style.fontFamily = `"${entry.family}", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
                sample.textContent = translate('The quick brown fox jumps over the lazy dog. 落霞与孤鹜齐飞，秋水共长天一色。');
                info.appendChild(sample);
            } else {
                const errEl = document.createElement('div');
                errEl.className = 'luker-font-manager-item-error';
                errEl.textContent = entry.error || translate('Font entry is corrupted.');
                info.appendChild(errEl);
            }

            const actions = document.createElement('div');
            actions.className = 'luker-font-manager-item-actions';

            if (entry.valid) {
                const renameBtn = document.createElement('button');
                renameBtn.type = 'button';
                renameBtn.className = 'menu_button menu_button_icon margin0';
                renameBtn.title = translate('Rename');
                renameBtn.setAttribute('aria-label', translate('Rename'));
                const renameIcon = document.createElement('i');
                renameIcon.className = 'fa-solid fa-pen';
                renameIcon.setAttribute('aria-hidden', 'true');
                renameBtn.appendChild(renameIcon);
                renameBtn.addEventListener('click', async () => {
                    const nextName = await Popup.show.input(
                        translate('Rename Font'),
                        translate('Enter a new display name for this font.'),
                        entry.name || '',
                    );
                    if (typeof nextName !== 'string' || !nextName.trim() || nextName.trim() === entry.name) {
                        return;
                    }
                    try {
                        showFeedback('');
                        await renameUserFont(entry.id, nextName.trim());
                        showFeedback(translate('Font renamed.'), 'ok');
                    } catch (err) {
                        showFeedback(err?.message || translate('Failed to rename custom font.'), 'error');
                    }
                });
                actions.appendChild(renameBtn);
            }

            const deleteBtn = document.createElement('button');
            deleteBtn.type = 'button';
            deleteBtn.className = 'menu_button menu_button_icon margin0';
            deleteBtn.title = translate('Delete');
            deleteBtn.setAttribute('aria-label', translate('Delete'));
            const deleteIcon = document.createElement('i');
            deleteIcon.className = 'fa-solid fa-trash-can';
            deleteIcon.setAttribute('aria-hidden', 'true');
            deleteBtn.appendChild(deleteIcon);
            deleteBtn.addEventListener('click', async () => {
                const confirmed = await Popup.show.confirm(
                    translate('Delete Font'),
                    t`Delete custom font "${entry.name || entry.id}"?`,
                );
                if (!confirmed) return;
                try {
                    showFeedback('');
                    await deleteUserFont(entry.id);
                    showFeedback(translate('Font deleted.'), 'ok');
                } catch (err) {
                    showFeedback(err?.message || translate('Failed to delete custom font.'), 'error');
                }
            });
            actions.appendChild(deleteBtn);

            item.append(info, actions);
            listContainer.appendChild(item);
        }
    };

    uploadBtn.addEventListener('click', async () => {
        const file = fileInput.files?.[0];
        if (!file) {
            showFeedback(translate('Please choose a font file first.'), 'error');
            return;
        }
        uploadBtn.disabled = true;
        try {
            showFeedback(translate('Uploading font...'), 'info');
            await uploadUserFont(file, { name: uploadNameInput.value.trim() || undefined });
            fileInput.value = '';
            uploadNameInput.value = '';
            showFeedback(translate('Font uploaded.'), 'ok');
        } catch (err) {
            showFeedback(err?.message || translate('Failed to upload custom font.'), 'error');
        } finally {
            uploadBtn.disabled = false;
        }
    });

    const handleImport = async () => {
        const rawUrl = urlInput.value.trim();
        if (!rawUrl) {
            showFeedback(translate('Please enter an online font URL.'), 'error');
            return;
        }
        importBtn.disabled = true;
        try {
            showFeedback(translate('Importing online font...'), 'info');
            const result = await importRemoteFont(rawUrl, { name: onlineNameInput.value.trim() || undefined });
            urlInput.value = '';
            onlineNameInput.value = '';
            const count = result.fonts?.length || 0;
            showFeedback(count > 1 ? t`Imported ${count} fonts.` : translate('Online font imported.'), 'ok');
        } catch (err) {
            showFeedback(err?.message || translate('Failed to import online font.'), 'error');
        } finally {
            importBtn.disabled = false;
        }
    };

    importBtn.addEventListener('click', handleImport);
    urlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            void handleImport();
        }
    });

    const unsub = onUserFontsChanged((fonts) => renderList(fonts));
    renderList(getUserFonts());
    void loadUserFonts({ force: true }).catch((err) => {
        showFeedback(err?.message || translate('Failed to load custom fonts.'), 'error');
    });

    const popup = new Popup(root, POPUP_TYPE.TEXT, '', {
        wide: true,
        large: false,
        allowVerticalScrolling: true,
        okButton: translate('Close'),
    });

    try {
        await popup.show();
    } finally {
        unsub();
    }
}
