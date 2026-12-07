import { t } from './i18n.js';
import { callGenericPopup, Popup, POPUP_TYPE } from './popup.js';
import { getFileExtension, humanFileSize, sortMoments, timestampToMoment } from './utils.js';
import { displayPastChats, getRequestHeaders, importCharacterChat } from '../script.js';
import { importGroupChat } from './group-chats.js';
import { openChatTimelineDialog, refreshTimelineEntryBadges } from './chat-timeline/index.js';

class BackupsBrowser {
    /** @type {HTMLElement} */
    #buttonElement;
    /** @type {HTMLElement} */
    #timelineButtonElement;
    /** @type {HTMLElement} */
    #buttonChevronIcon;
    /** @type {HTMLElement} */
    #backupsListElement;
    /** @type {AbortController} */
    #loadingAbortController;
    /** @type {boolean} */
    #isOpen = false;
    /** @type {boolean} */
    #isPruning = false;

    get isOpen() {
        return this.#isOpen;
    }

    /**
     * View a backup file content.
     * @param {string} name File name of the backup to view.
     * @returns {Promise<void>}
     */
    async viewBackup(name) {
        const response = await fetch('/api/backups/chat/download', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: name }),
        });

        if (!response.ok) {
            toastr.error(t`Failed to download backup, try again later.`);
            console.error('Failed to download chat backup:', response.statusText);
            return;
        }

        try {
            /** @type {ChatMessage[]} */
            const parsedLines = [];
            const fileText = await response.text();
            fileText.split('\n').forEach(line => {
                try {
                    /** @type {ChatMessage} */
                    const lineData = JSON.parse(line);
                    if (lineData?.mes) {
                        parsedLines.push(lineData);
                    }
                } catch (error) {
                    console.error('Failed to parse chat backup line:', error);
                }
            });
            const textArea = document.createElement('textarea');
            textArea.classList.add('text_pole', 'monospace', 'textarea_compact', 'margin0', 'height100p');
            textArea.readOnly = true;
            textArea.value = parsedLines.map(l => `${l.name} [${timestampToMoment(l.send_date).format('lll')}]\n${l.mes}`).join('\n\n\n');
            await callGenericPopup(textArea, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true, large: true, wide: true });
        } catch (error) {
            console.error('Failed to parse chat backup content:', error);
            toastr.error(t`Failed to parse backup content.`);
            return;
        }
    }

    /**
     * Restore a backup by importing it.
     * @param {string} name File name of the backup to restore.
     * @returns {Promise<void>}
     */
    async restoreBackup(name) {
        const response = await fetch('/api/backups/chat/download', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: name }),
        });

        if (!response.ok) {
            toastr.error(t`Failed to download backup, try again later.`);
            console.error('Failed to download chat backup:', response.statusText);
            return;
        }

        const blob = await response.blob();
        const file = new File([blob], name, { type: 'application/octet-stream' });

        const extension = getFileExtension(file);

        if (extension !== 'jsonl') {
            toastr.warning(t`Only .jsonl files are supported for chat imports.`);
            return;
        }

        const context = Luker.getContext();

        const formData = new FormData();
        formData.set('file_type', extension);
        formData.set('avatar', file);
        formData.set('avatar_url', context.characters[context.characterId]?.avatar || '');
        formData.set('user_name', context.name1);
        formData.set('character_name', context.name2);

        const importFn = context.groupId ? importGroupChat : importCharacterChat;
        const result = await importFn(formData, { refresh: false });

        if (result.length === 0) {
            toastr.error(t`Failed to import chat backup, try again later.`);
            return;
        }

        toastr.success(`Chat imported: ${result.join(', ')}`);
        await displayPastChats(result);
    }

    /**
     * Delete a backup file.
     * @param {string} name File name of the backup to delete.
     * @returns {Promise<boolean>} True if deleted, false otherwise.
     */
    async deleteBackup(name) {
        const confirm = await Popup.show.confirm(t`Are you sure?`);
        if (!confirm) {
            return false;
        }

        const response = await fetch('/api/backups/chat/delete', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ name: name }),
        });

        if (!response.ok) {
            toastr.error(t`Failed to delete backup, try again later.`);
            console.error('Failed to delete chat backup:', response.statusText);
            return false;
        }

        toastr.success(t`Backup deleted successfully.`);
        return true;
    }

    /**
     * Prunes older duplicate chat backups, keeping only the latest backup per character or group chat.
     * @returns {Promise<void>}
     */
    async pruneBackups() {
        if (this.#isPruning) {
            return;
        }
        this.#isPruning = true;
        const toolbarButton = this.#backupsListElement?.querySelector('.chatBackupsKeepLatestButton');
        if (toolbarButton instanceof HTMLButtonElement) {
            toolbarButton.disabled = true;
        }
        try {
            const previewResponse = await fetch('/api/backups/chat/prune', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ dryRun: true }),
            });
            if (!previewResponse.ok) {
                throw new Error(previewResponse.statusText || `HTTP ${previewResponse.status}`);
            }
            const preview = await previewResponse.json();
            if (!preview || typeof preview.deletedCount !== 'number') {
                throw new Error('Unexpected response format for chat backups prune preview.');
            }
            if (preview.deletedCount === 0) {
                toastr.info(t`Every chat already has at most one backup.`);
                return;
            }

            const confirmText = t`This will keep the latest backup for each character or group chat and permanently delete ${preview.deletedCount} older backup(s) (${humanFileSize(preview.freedBytes)}). THIS CANNOT BE UNDONE!`;
            const confirmed = await Popup.show.confirm(t`Keep only latest backups?`, confirmText);
            if (!confirmed) {
                return;
            }

            const pruneResponse = await fetch('/api/backups/chat/prune', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ dryRun: false }),
            });
            if (!pruneResponse.ok) {
                throw new Error(pruneResponse.statusText || `HTTP ${pruneResponse.status}`);
            }
            const result = await pruneResponse.json();
            toastr.success(t`Removed ${result.deletedCount} older chat backup(s) (${humanFileSize(result.freedBytes)} freed).`);

            if (this.#isOpen) {
                if (this.#loadingAbortController) {
                    this.#loadingAbortController.abort();
                }
                this.#loadingAbortController = new AbortController();
                await this.loadBackupsIntoList(this.#loadingAbortController.signal);
            }
        } catch (error) {
            console.error('Failed to prune chat backups:', error);
            toastr.error(t`Failed to clean up chat backups, try again later.`);
        } finally {
            this.#isPruning = false;
            const currentButton = this.#backupsListElement?.querySelector('.chatBackupsKeepLatestButton');
            if (currentButton instanceof HTMLButtonElement) {
                currentButton.disabled = false;
            }
        }
    }

    /**
     * Load backups and populate the list element.
     * @param {AbortSignal} signal Signal to abort loading.
     * @returns {Promise<void>}
     */
    async loadBackupsIntoList(signal) {
        if (!this.#backupsListElement) {
            return;
        }

        this.#backupsListElement.innerHTML = '';

        /** @type {import('../../src/endpoints/chats.js').ChatInfo[]} */
        let backupsList;
        try {
            const response = await fetch('/api/backups/chat/get', {
                method: 'POST',
                headers: getRequestHeaders(),
                signal,
            });

            if (!response.ok) {
                throw new Error(response.statusText || `HTTP ${response.status}`);
            }

            backupsList = await response.json();
            if (!Array.isArray(backupsList)) {
                throw new Error('Unexpected response format for chat backups list.');
            }
        } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError') {
                return;
            }
            console.error('Failed to load chat backups list:', error);
            const errorText = t`Failed to load chat backups, try again later.`;
            toastr.error(errorText);
            const errorElement = document.createElement('div');
            errorElement.classList.add('chatBackupsListError');
            errorElement.textContent = errorText;
            this.#backupsListElement.appendChild(errorElement);
            return;
        }

        if (signal?.aborted) {
            return;
        }

        if (backupsList.length === 0) {
            const emptyElement = document.createElement('div');
            emptyElement.classList.add('chatBackupsListEmpty');
            emptyElement.textContent = t`No chat backups found.`;
            this.#backupsListElement.appendChild(emptyElement);
            return;
        }

        if (backupsList.length > 1) {
            const toolbar = document.createElement('div');
            toolbar.classList.add('chatBackupsListToolbar');

            const keepLatestButton = document.createElement('button');
            keepLatestButton.type = 'button';
            keepLatestButton.classList.add('menu_button', 'menu_button_icon', 'chatBackupsKeepLatestButton');
            keepLatestButton.title = t`Keep only the latest backup for each character or group chat`;

            const keepLatestIcon = document.createElement('i');
            keepLatestIcon.classList.add('fa-solid', 'fa-fw', 'fa-compress');

            const keepLatestText = document.createElement('span');
            keepLatestText.textContent = t`Keep only latest`;

            keepLatestButton.appendChild(keepLatestIcon);
            keepLatestButton.appendChild(keepLatestText);
            keepLatestButton.addEventListener('click', async () => {
                await this.pruneBackups();
            });

            toolbar.appendChild(keepLatestButton);
            this.#backupsListElement.appendChild(toolbar);
        }

        for (const backup of backupsList.sort((a, b) => sortMoments(timestampToMoment(a.last_mes), timestampToMoment(b.last_mes)))) {
            const listItem = document.createElement('div');
            listItem.classList.add('chatBackupsListItem');

            const backupName = document.createElement('div');
            backupName.textContent = backup.file_name;
            backupName.classList.add('chatBackupsListItemName');

            const backupInfo = document.createElement('div');
            backupInfo.classList.add('chatBackupsListItemInfo');
            backupInfo.textContent = `${timestampToMoment(backup.last_mes).format('lll')} (${backup.file_size}, ${backup.chat_items} 💬)`;

            const actionsList = document.createElement('div');
            actionsList.classList.add('chatBackupsListItemActions');

            const viewButton = document.createElement('div');
            viewButton.classList.add('right_menu_button', 'fa-solid', 'fa-eye');
            viewButton.title = t`View backup`;
            viewButton.addEventListener('click', async () => {
                await this.viewBackup(backup.file_name);
            });

            const restoreButton = document.createElement('div');
            restoreButton.classList.add('right_menu_button', 'fa-solid', 'fa-rotate-left');
            restoreButton.title = t`Restore backup`;
            restoreButton.addEventListener('click', async () => {
                await this.restoreBackup(backup.file_name);
            });

            const deleteButton = document.createElement('div');
            deleteButton.classList.add('right_menu_button', 'fa-solid', 'fa-trash');
            deleteButton.title = t`Delete backup`;
            deleteButton.addEventListener('click', async () => {
                const isDeleted = await this.deleteBackup(backup.file_name);
                if (isDeleted) {
                    listItem.remove();
                    const remainingItems = this.#backupsListElement.querySelectorAll('.chatBackupsListItem').length;
                    if (remainingItems <= 1) {
                        this.#backupsListElement.querySelector('.chatBackupsListToolbar')?.remove();
                    }
                    if (remainingItems === 0) {
                        const emptyElement = document.createElement('div');
                        emptyElement.classList.add('chatBackupsListEmpty');
                        emptyElement.textContent = t`No chat backups found.`;
                        this.#backupsListElement.appendChild(emptyElement);
                    }
                }
            });

            actionsList.appendChild(viewButton);
            actionsList.appendChild(restoreButton);
            actionsList.appendChild(deleteButton);

            listItem.appendChild(backupName);
            listItem.appendChild(backupInfo);
            listItem.appendChild(actionsList);

            this.#backupsListElement.appendChild(listItem);
        }
    }

    closeBackups() {
        if (!this.#isOpen) {
            return;
        }

        this.#isOpen = false;
        if (this.#buttonChevronIcon) {
            this.#buttonChevronIcon.classList.remove('fa-chevron-up');
            this.#buttonChevronIcon.classList.add('fa-chevron-down');
        }
        if (this.#backupsListElement) {
            this.#backupsListElement.classList.remove('open');
            this.#backupsListElement.innerHTML = '';
        }
        if (this.#loadingAbortController) {
            this.#loadingAbortController.abort();
            this.#loadingAbortController = null;
        }
    }

    openBackups() {
        if (this.#isOpen) {
            return;
        }

        this.#isOpen = true;
        if (this.#buttonChevronIcon) {
            this.#buttonChevronIcon.classList.remove('fa-chevron-down');
            this.#buttonChevronIcon.classList.add('fa-chevron-up');
        }
        if (this.#backupsListElement) {
            this.#backupsListElement.classList.add('open');
        }
        if (this.#loadingAbortController) {
            this.#loadingAbortController.abort();
            this.#loadingAbortController = null;
        }

        this.#loadingAbortController = new AbortController();
        this.loadBackupsIntoList(this.#loadingAbortController.signal);
    }

    renderButton() {
        if (this.#buttonElement) {
            return;
        }

        const sibling = document.getElementById('select_chat_search');
        if (!sibling) {
            console.error('Could not find sibling element for BackupsBrowser button');
            return;
        }

        const button = document.createElement('button');
        button.classList.add('menu_button', 'menu_button_icon');

        const buttonIcon = document.createElement('i');
        buttonIcon.classList.add('fa-solid', 'fa-box-open');

        const buttonText = document.createElement('span');
        buttonText.textContent = t`Backups`;
        buttonText.title = t`Browse chat backups`;

        const chevronIcon = document.createElement('i');
        chevronIcon.classList.add('fa-solid', 'fa-chevron-down', 'fa-sm');

        button.appendChild(buttonIcon);
        button.appendChild(buttonText);
        button.appendChild(chevronIcon);

        button.addEventListener('click', () => {
            if (this.#isOpen) {
                this.closeBackups();
            } else {
                this.openBackups();
            }
        });

        sibling.parentNode.insertBefore(button, sibling);

        if (!this.#timelineButtonElement) {
            const tlButton = document.createElement('button');
            tlButton.id = 'chat_timeline_manage_btn';
            tlButton.type = 'button';
            tlButton.classList.add('menu_button', 'menu_button_icon');
            tlButton.title = t`Open Timeline Backup & Branch Tree`;

            const tlIcon = document.createElement('i');
            tlIcon.classList.add('fa-solid', 'fa-code-branch', 'fa-fw');

            const tlText = document.createElement('span');
            tlText.textContent = t`Timeline`;

            const tlDot = document.createElement('span');
            tlDot.className = 'ctl-entry-dot is-off';
            tlDot.dataset.ctlBadgeDot = '1';

            tlButton.append(tlIcon, tlText, tlDot);
            tlButton.addEventListener('click', () => {
                void openChatTimelineDialog();
            });
            sibling.parentNode.insertBefore(tlButton, sibling);
            this.#timelineButtonElement = tlButton;
        }

        this.#buttonElement = button;
        this.#buttonChevronIcon = chevronIcon;
    }

    refreshTimelineBadge() {
        void refreshTimelineEntryBadges();
    }

    renderBackupsList() {
        if (this.#backupsListElement) {
            return;
        }

        const sibling = document.getElementById('select_chat_div');
        if (!sibling) {
            console.error('Could not find sibling element for BackupsBrowser list');
            return;
        }

        const list = document.createElement('div');
        list.classList.add('chatBackupsList');

        sibling.parentNode.insertBefore(list, sibling);
        this.#backupsListElement = list;
    }
}

const backupsBrowser = new BackupsBrowser();

export function addChatBackupsBrowser() {
    backupsBrowser.renderButton();
    backupsBrowser.renderBackupsList();
    backupsBrowser.refreshTimelineBadge();

    // Refresh the backups list if it's already open
    if (backupsBrowser.isOpen) {
        backupsBrowser.closeBackups();
        backupsBrowser.openBackups();
    }
}
