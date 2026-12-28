import {
    flushPendingSettingsSave,
    getRequestHeaders,
    reconcileServerSettingsDelta,
} from '../../../../../script.js';
import { t } from '../../../../i18n.js';
import { commitTrashToken, restoreTrashToken } from '../../../../lib/trash-client.js';
import {
    buildCompactSortableDragHelper,
    ensureSortableHandleClassBatching,
    resolveSortableAppendTarget,
    styleCompactSortablePlaceholder,
} from '../../../../lib/sortable-helpers.js';
import { Popup } from '../../../../popup.js';
import { invalidateResourceReadsByPrefix } from '../../../../resource-read.js';
import { showUndoToast } from '../../../../undo-toast.js';
import { resolvePublicAssetUrl } from '../../../../util/asset-url.js';
import { escapeHtml, getSortableDelay } from '../../../../utils.js';
import { log, warn } from '../../index.js';
import { QuickReply } from '../QuickReply.js';
import { QuickReplySet } from '../QuickReplySet.js';
import { QuickReplySetLink } from '../QuickReplySetLink.js';
import { QuickReplySettings } from '../QuickReplySettings.js';
import { mountBehaviorSummary } from '../../../../lens-shared/behavior-summary.js';
import { syncLukerSelect } from '../../../../lens-shared/select.js';
import {
    buildQuickReplyGlobalSummary,
    buildQuickReplySetSummary,
} from '../behavior-summary-models.js';

function extractDeltaOperations(settingsDelta) {
    if (Array.isArray(settingsDelta)) {
        return settingsDelta;
    }
    if (Array.isArray(settingsDelta?.operations)) {
        return settingsDelta.operations;
    }
    return [];
}

function collectAllQrConfigs(settings) {
    return Array.from(new Set([
        settings?.config,
        settings?.chatConfig,
        settings?.charConfig,
        ...Object.values(settings?.characterConfigs ?? {}),
    ].filter(Boolean)));
}

function translateSummary(text, key = null) {
    const fn = globalThis.Luker?.getContext?.()?.translate ?? globalThis.__i18n?.translate;
    return typeof fn === 'function' ? fn(String(text ?? ''), key) : String(text ?? '');
}

function countConfigSets(config) {
    if (!Array.isArray(config?.setList)) {
        return { visible: 0, hidden: 0 };
    }
    let visible = 0;
    let hidden = 0;
    for (const link of config.setList) {
        if (!link?.set || link.set.isDeleted) {
            continue;
        }
        if (link.isVisible === false) {
            hidden += 1;
        } else {
            visible += 1;
        }
    }
    return { visible, hidden };
}

function getConfigSetLinkState(config, targetSet, setName) {
    if (!Array.isArray(config?.setList)) {
        return { linked: false, visible: false };
    }
    let linked = false;
    let visible = false;
    for (const link of config.setList) {
        const linkedSet = link?.set;
        if (!linkedSet || linkedSet.isDeleted) {
            continue;
        }
        if (linkedSet === targetSet || (Boolean(setName) && linkedSet.name === setName)) {
            linked = true;
            if (link.isVisible !== false) {
                visible = true;
            }
        }
    }
    return { linked, visible };
}

export class SettingsUi {
    /** @type {QuickReplySettings} */ settings;

    /** @type {HTMLElement} */ template;
    /** @type {HTMLElement} */ dom;

    /**@type {HTMLInputElement}*/ isEnabled;
    /**@type {HTMLInputElement}*/ isCombined;
    /**@type {HTMLInputElement}*/ showPopoutButton;

    /**@type {HTMLElement}*/ globalSetList;

    /**@type {HTMLElement}*/ chatSetList;
    /**@type {HTMLElement}*/ characterSetList;

    /**@type {QuickReplySet}*/ currentQrSet;
    /**@type {HTMLInputElement}*/ disableSend;
    /**@type {HTMLInputElement}*/ placeBeforeInput;
    /**@type {HTMLInputElement}*/ injectInput;
    /**@type {HTMLInputElement}*/ color;
    /**@type {HTMLInputElement}*/ onlyBorderColor;
    /**@type {HTMLSelectElement}*/ currentSet;

    globalSummaryHandle = null;
    setSummaryHandle = null;
    settingsUnsubscribe = null;
    #suppressColorChangeDepth = 0;
    #awaitingInitialPickerConnect = false;
    #hasUserColorInteraction = false;

    setColorPickerValue(value) {
        if (!this.color) return;
        this.#suppressColorChangeDepth += 1;
        try {
            // @ts-ignore
            this.color.color = value ?? 'transparent';
        } finally {
            this.#suppressColorChangeDepth -= 1;
        }
    }


    constructor(/**@type {QuickReplySettings}*/settings) {
        this.settings = settings;
        settings.onRequestEditSet = (qrs) => this.selectQrSet(qrs);
    }


    rerender() {
        if (!this.dom) return;
        const content = this.dom.querySelector('.inline-drawer-content');
        content.innerHTML = '';
        // @ts-ignore
        Array.from(this.template.querySelector('.inline-drawer-content').cloneNode(true).children).forEach(el => {
            content.append(el);
        });
        this.prepareDom();
    }
    unrender() {
        this.destroyBehaviorSummaries();
        this.dom?.remove();
        this.dom = null;
    }
    async render() {
        if (!this.dom) {
            const response = await fetch(resolvePublicAssetUrl('scripts/extensions/quick-reply/html/settings.html'));
            if (response.ok) {
                this.template = document.createRange().createContextualFragment(await response.text()).querySelector('#qr--settings');
                // @ts-ignore
                this.dom = this.template.cloneNode(true);
                this.prepareDom();
            } else {
                warn('failed to fetch settings template');
            }
        }
        return this.dom;
    }


    prepareGeneralSettings() {
        // general settings
        this.isEnabled = this.dom.querySelector('#qr--isEnabled');
        this.isEnabled.checked = this.settings.isEnabled;
        this.isEnabled.addEventListener('click', () => this.onIsEnabled());

        this.isCombined = this.dom.querySelector('#qr--isCombined');
        this.isCombined.checked = this.settings.isCombined;
        this.isCombined.addEventListener('click', () => this.onIsCombined());

        this.showPopoutButton = this.dom.querySelector('#qr--showPopoutButton');
        this.showPopoutButton.checked = this.settings.showPopoutButton;
        this.showPopoutButton.addEventListener('click', () => this.onShowPopoutButton());
    }

    prepareGlobalSetList() {
        const dom = this.template.querySelector('#qr--global');
        const clone = dom.cloneNode(true);
        // @ts-ignore
        this.settings.config.renderSettingsInto(clone);
        this.dom.querySelector('#qr--global').replaceWith(clone);
        this.refreshBehaviorSummaries();
    }
    prepareChatSetList() {
        const dom = this.template.querySelector('#qr--chat');
        const clone = dom.cloneNode(true);
        if (this.settings.chatConfig) {
            // @ts-ignore
            this.settings.chatConfig.renderSettingsInto(clone);
        } else {
            const info = document.createElement('div'); {
                info.textContent = 'No active chat.';
                // @ts-ignore
                clone.append(info);
            }
        }
        this.dom.querySelector('#qr--chat').replaceWith(clone);
        this.refreshBehaviorSummaries();
    }
    prepareCharacterSetList() {
        const dom = this.template.querySelector('#qr--character');
        const clone = /** @type {HTMLElement} */ (dom.cloneNode(true));

        if (!this.settings.charConfig) {
            const setListContainer = /** @type {HTMLElement} */ (clone.querySelector('.qr--setList'));
            setListContainer.innerHTML = '';
            const info = document.createElement('div');
            info.textContent = 'No character is currently loaded.';
            setListContainer.append(info);
        } else {
            // Let the config object handle its own rendering. It will render an empty list if there are no sets,
            // but the "add" button will always be functional.
            this.settings.charConfig.renderSettingsInto(clone);
        }

        // Replace the old DOM element with our newly prepared clone.
        this.dom.querySelector('#qr--character').replaceWith(clone);
        this.refreshBehaviorSummaries();
    }

    prepareQrEditor() {
        // qr editor
        this.dom.querySelector('#qr--set-rename').addEventListener('click', async () => this.renameQrSet());
        this.dom.querySelector('#qr--set-new').addEventListener('click', async () => this.addQrSet());
        /**@type {HTMLInputElement}*/
        const importFile = this.dom.querySelector('#qr--set-importFile');
        importFile.addEventListener('change', async () => {
            await this.importQrSet(importFile.files);
            importFile.value = null;
        });
        this.dom.querySelector('#qr--set-import').addEventListener('click', () => importFile.click());
        this.dom.querySelector('#qr--set-export').addEventListener('click', async () => this.exportQrSet());
        this.dom.querySelector('#qr--set-duplicate').addEventListener('click', async () => this.duplicateQrSet());
        this.dom.querySelector('#qr--set-delete').addEventListener('click', async () => this.deleteQrSet());
        this.dom.querySelector('#qr--set-add').addEventListener('click', async () => {
            this.currentQrSet.addQuickReply();
        });
        this.dom.querySelector('#qr--set-paste').addEventListener('click', async () => {
            const text = await navigator.clipboard.readText();
            this.currentQrSet.addQuickReplyFromText(text);
        });
        this.dom.querySelector('#qr--set-importQr').addEventListener('click', async () => {
            const inp = document.createElement('input'); {
                inp.type = 'file';
                inp.accept = '.json';
                inp.addEventListener('change', async () => {
                    if (inp.files.length > 0) {
                        for (const file of inp.files) {
                            const text = await file.text();
                            this.currentQrSet.addQuickReply(JSON.parse(text));
                        }
                    }
                });
                inp.click();
            }
        });
        this.qrList = this.dom.querySelector('#qr--set-qrList');
        this.currentSet = this.dom.querySelector('#qr--set');
        this.currentSet.addEventListener('change', () => this.onQrSetChange());
        QuickReplySet.list.toSorted((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())).forEach(qrs => {
            const opt = document.createElement('option'); {
                opt.value = qrs.name;
                opt.textContent = qrs.name;
                this.currentSet.append(opt);
            }
        });
        this.disableSend = this.dom.querySelector('#qr--disableSend');
        this.disableSend.addEventListener('click', () => {
            const qrs = this.currentQrSet;
            qrs.disableSend = this.disableSend.checked;
            qrs.save();
            this.refreshBehaviorSummaries();
        });
        this.placeBeforeInput = this.dom.querySelector('#qr--placeBeforeInput');
        this.placeBeforeInput.addEventListener('click', () => {
            const qrs = this.currentQrSet;
            qrs.placeBeforeInput = this.placeBeforeInput.checked;
            qrs.save();
            this.refreshBehaviorSummaries();
        });
        this.injectInput = this.dom.querySelector('#qr--injectInput');
        this.injectInput.addEventListener('click', () => {
            const qrs = this.currentQrSet;
            qrs.injectInput = this.injectInput.checked;
            qrs.save();
            this.refreshBehaviorSummaries();
        });
        this.color = this.dom.querySelector('#qr--color');
        this.#awaitingInitialPickerConnect = !this.dom.closest('body');
        this.#hasUserColorInteraction = false;
        const markUserColorInteraction = () => {
            this.#hasUserColorInteraction = true;
            this.#awaitingInitialPickerConnect = false;
        };
        this.color.addEventListener('pointerdown', markUserColorInteraction);
        this.color.addEventListener('mousedown', markUserColorInteraction);
        this.color.addEventListener('keydown', markUserColorInteraction);
        this.color.addEventListener('click', markUserColorInteraction);
        this.setColorPickerValue(this.currentQrSet?.color ?? 'transparent');
        this.color.addEventListener('change', (evt) => {
            if (this.#suppressColorChangeDepth > 0) return;
            if (!this.dom.closest('body')) return;
            const qrs = this.currentQrSet;
            if (!qrs) return;
            if (this.#awaitingInitialPickerConnect && !this.#hasUserColorInteraction) {
                this.#awaitingInitialPickerConnect = false;
                this.setColorPickerValue(qrs.color ?? 'transparent');
                return;
            }
            // @ts-ignore
            const nextColor = evt?.detail?.rgb;
            if (typeof nextColor !== 'string' || nextColor === qrs.color) return;
            qrs.color = nextColor;
            qrs.save();
            this.currentQrSet.updateColor();
            this.refreshBehaviorSummaries();
        });
        this.dom.querySelector('#qr--colorClear').addEventListener('click', () => {
            const qrs = this.currentQrSet;
            this.setColorPickerValue('transparent');
            qrs.color = 'transparent';
            qrs.save();
            this.currentQrSet.updateColor();
            this.refreshBehaviorSummaries();
        });
        this.onlyBorderColor = this.dom.querySelector('#qr--onlyBorderColor');
        this.onlyBorderColor.addEventListener('click', () => {
            const qrs = this.currentQrSet;
            qrs.onlyBorderColor = this.onlyBorderColor.checked;
            qrs.save();
            this.currentQrSet.updateColor();
            this.refreshBehaviorSummaries();
        });
        this.onQrSetChange();
    }
    onQrSetChange() {
        this.currentQrSet = QuickReplySet.get(this.currentSet.value) ?? new QuickReplySet();
        this.disableSend.checked = this.currentQrSet.disableSend;
        this.placeBeforeInput.checked = this.currentQrSet.placeBeforeInput;
        this.injectInput.checked = this.currentQrSet.injectInput;
        this.setColorPickerValue(this.currentQrSet.color ?? 'transparent');
        this.onlyBorderColor.checked = this.currentQrSet.onlyBorderColor;
        this.qrList.innerHTML = '';
        const qrsDom = this.currentQrSet.renderSettings();
        this.qrList.append(qrsDom);
        ensureSortableHandleClassBatching();
        const $qrsDom = $(qrsDom);
        // @ts-ignore
        if ($qrsDom.sortable('instance') !== undefined) {
            // @ts-ignore
            $qrsDom.sortable('destroy');
        }
        // @ts-ignore
        $qrsDom.sortable({
            delay: getSortableDelay(),
            handle: '.drag-handle',
            helper: (_event, ui) => {
                const itemEl = ui?.get?.(0) || ui?.[0];
                const label = itemEl?.querySelector?.('.qr--set-itemLabel')?.value;
                const messageFirstLine = String(itemEl?.querySelector?.('.qr--set-itemMessage')?.value ?? '')
                    .split(/\r?\n/, 1)[0];
                return buildCompactSortableDragHelper(ui, {
                    className: 'qr-drag-helper',
                    title: String(label ?? '').trim() || messageFirstLine,
                    fallbackTitle: 'Quick Reply',
                });
            },
            appendTo: resolveSortableAppendTarget(qrsDom),
            tolerance: 'pointer',
            forcePlaceholderSize: false,
            placeholder: 'qr-sortable-placeholder',
            cursor: 'grabbing',
            scroll: true,
            scrollSensitivity: 60,
            scrollSpeed: 18,
            start: (_event, ui) => {
                styleCompactSortablePlaceholder(ui);
            },
            stop: () => this.onQrListSort(),
        });
        this.refreshBehaviorSummaries();
    }


    destroyBehaviorSummaries() {
        if (typeof this.settingsUnsubscribe === 'function') {
            this.settingsUnsubscribe();
            this.settingsUnsubscribe = null;
        }
        this.globalSummaryHandle?.destroy();
        this.globalSummaryHandle = null;
        this.setSummaryHandle?.destroy();
        this.setSummaryHandle = null;
    }

    refreshBehaviorSummaries() {
        this.globalSummaryHandle?.refresh();
        this.setSummaryHandle?.refresh();
    }

    mountBehaviorSummaries() {
        this.destroyBehaviorSummaries();
        if (!this.dom) {
            return;
        }

        if (typeof this.settings?.subscribe === 'function') {
            this.settingsUnsubscribe = this.settings.subscribe(() => this.refreshBehaviorSummaries());
        }

        const drawerContent = this.dom.querySelector('.inline-drawer-content');
        if (drawerContent) {
            this.globalSummaryHandle = mountBehaviorSummary({
                id: 'quick-reply-global',
                root: drawerContent,
                anchor: drawerContent,
                position: 'prepend',
                ariaLabel: translateSummary('Quick Reply global settings summary'),
                fields: {
                    isEnabled: { selector: '#qr--isEnabled', highlight: 'label' },
                    isCombined: { selector: '#qr--isCombined', highlight: 'label' },
                    showPopoutButton: { selector: '#qr--showPopoutButton', highlight: 'label' },
                    globalSets: { selector: '#qr--global-setListAdd', highlight: '#qr--global' },
                    chatSets: { selector: '#qr--chat-setListAdd', highlight: '#qr--chat' },
                    charSets: { selector: '#qr--character-setListAdd', highlight: '#qr--character' },
                },
                readState: (rootEl) => {
                    const globalCounts = countConfigSets(this.settings?.config);
                    const chatCounts = countConfigSets(this.settings?.chatConfig);
                    const charCounts = countConfigSets(this.settings?.charConfig);
                    return {
                        isEnabled: Boolean(rootEl.querySelector('#qr--isEnabled')?.checked),
                        isCombined: Boolean(rootEl.querySelector('#qr--isCombined')?.checked),
                        showPopoutButton: Boolean(rootEl.querySelector('#qr--showPopoutButton')?.checked),
                        globalCount: globalCounts.visible,
                        chatCount: chatCounts.visible,
                        charCount: charCounts.visible,
                        hiddenCount: globalCounts.hidden + chatCounts.hidden + charCounts.hidden,
                        hasChat: Boolean(this.settings?.chatConfig),
                        hasCharacter: Boolean(this.settings?.charConfig),
                        i18n: translateSummary,
                    };
                },
                build: buildQuickReplyGlobalSummary,
            });
        }

        const editorEl = this.dom.querySelector('#qr--editor');
        const setSettingsEl = this.dom.querySelector('#qr--set-settings');
        if (editorEl && setSettingsEl) {
            this.setSummaryHandle = mountBehaviorSummary({
                id: 'quick-reply-set',
                root: editorEl,
                anchor: setSettingsEl,
                position: 'prepend',
                ariaLabel: translateSummary('Quick Reply per-set behavior summary'),
                fields: {
                    setName: '#qr--set',
                    disableSend: { selector: '#qr--disableSend', highlight: 'label' },
                    placeBeforeInput: { selector: '#qr--placeBeforeInput', highlight: 'label' },
                    injectInput: { selector: '#qr--injectInput', highlight: 'label' },
                    onlyBorderColor: { selector: '#qr--onlyBorderColor', highlight: 'label' },
                },
                readState: (rootEl) => {
                    const qrs = this.currentQrSet;
                    const setName = String(qrs?.name ?? rootEl.querySelector('#qr--set')?.value ?? '').trim();
                    const linkedScopes = [];
                    const visibleScopes = [];
                    if (setName) {
                        const scopes = [
                            ['global', this.settings?.config],
                            ['chat', this.settings?.chatConfig],
                            ['character', this.settings?.charConfig],
                        ];
                        for (const [scopeName, cfg] of scopes) {
                            const linkState = getConfigSetLinkState(cfg, qrs, setName);
                            if (linkState.linked) {
                                linkedScopes.push(scopeName);
                                if (linkState.visible) {
                                    visibleScopes.push(scopeName);
                                }
                            }
                        }
                    }
                    return {
                        setName,
                        disableSend: Boolean(rootEl.querySelector('#qr--disableSend')?.checked),
                        placeBeforeInput: Boolean(rootEl.querySelector('#qr--placeBeforeInput')?.checked),
                        injectInput: Boolean(rootEl.querySelector('#qr--injectInput')?.checked),
                        linkedScopes,
                        visibleScopes,
                        i18n: translateSummary,
                    };
                },
                build: buildQuickReplySetSummary,
            });
        }
    }


    prepareDom() {
        this.prepareGeneralSettings();
        this.prepareGlobalSetList();
        this.prepareChatSetList();
        this.prepareCharacterSetList();
        this.prepareQrEditor();
        this.mountBehaviorSummaries();
    }


    async onIsEnabled() {
        this.settings.isEnabled = this.isEnabled.checked;
        this.settings.save();
        this.refreshBehaviorSummaries();
    }

    async onIsCombined() {
        this.settings.isCombined = this.isCombined.checked;
        this.settings.save();
        this.refreshBehaviorSummaries();
    }

    async onShowPopoutButton() {
        this.settings.showPopoutButton = this.showPopoutButton.checked;
        this.settings.save();
        this.refreshBehaviorSummaries();
    }

    async onGlobalSetListSort() {
        this.settings.config.setList = Array.from(this.globalSetList.children).map((it, idx) => {
            const set = this.settings.config.setList[Number(it.getAttribute('data-order'))];
            it.setAttribute('data-order', String(idx));
            return set;
        });
        this.settings.save();
    }

    async onChatSetListSort() {
        this.settings.chatConfig.setList = Array.from(this.chatSetList.children).map((it, idx) => {
            const set = this.settings.chatConfig.setList[Number(it.getAttribute('data-order'))];
            it.setAttribute('data-order', String(idx));
            return set;
        });
        this.settings.save();
    }

    updateOrder(list) {
        Array.from(list.children).forEach((it, idx) => {
            it.setAttribute('data-order', idx);
        });
    }

    async onQrListSort() {
        this.currentQrSet.qrList = Array.from(this.qrList.querySelectorAll('.qr--set-item')).map((it, idx) => {
            const qr = this.currentQrSet.qrList.find(qr => qr.id == Number(it.getAttribute('data-id')));
            it.setAttribute('data-order', String(idx));
            return qr;
        });
        this.currentQrSet.save();
    }

    async deleteQrSet() {
        if (!this.currentQrSet || !this.currentQrSet.name) {
            return;
        }
        const confirmed = await Popup.show.confirm(t`Delete Quick Reply Set`, t`Are you sure you want to delete the Quick Reply Set "${escapeHtml(this.currentQrSet.name)}"?`);
        if (confirmed) {
            try {
                const deleted = await this.doDeleteQrSet(this.currentQrSet, { undoable: true });
                if (deleted) {
                    this.rerender();
                }
            } catch (error) {
                if (!error?.notified && typeof toastr !== 'undefined') {
                    toastr.error(String(error?.message || error));
                }
            }
        }
    }
    async doDeleteQrSet(qrs, { undoable = true } = {}) {
        if (!qrs) {
            return null;
        }
        const deletedName = qrs.name;
        const originalListIndex = QuickReplySet.list.indexOf(qrs);
        const wasSelectedInEditor = Boolean(
            (this.currentSet && this.currentSet.value === deletedName) || this.currentQrSet === qrs,
        );
        const allConfigs = collectAllQrConfigs(this.settings);
        /** @type {Array<{ config: import('../QuickReplyConfig.js').QuickReplyConfig, entries: Array<{ index: number, isVisible: boolean }> }>} */
        const bindingSnapshots = [];
        for (const cfg of allConfigs) {
            if (!Array.isArray(cfg.setList)) {
                continue;
            }
            const entries = [];
            for (let i = 0; i < cfg.setList.length; i++) {
                const link = cfg.setList[i];
                if (link?.set === qrs || (Boolean(deletedName) && link?.set?.name === deletedName)) {
                    entries.push({
                        index: i,
                        isVisible: link.isVisible !== false,
                    });
                }
            }
            if (entries.length > 0) {
                bindingSnapshots.push({ config: cfg, entries });
            }
        }

        let effectiveUndoable = undoable;
        let deleteResult;
        try {
            deleteResult = await qrs.delete({ undoable: effectiveUndoable });
        } catch (error) {
            if (effectiveUndoable && error?.code === 'invalid_resource') {
                const confirmedPermanent = await Popup.show.confirm(
                    t`Permanently delete unreadable files?`,
                    t`This Quick Reply Set contains unreadable data and cannot be moved to trash. Permanently delete it? This cannot be undone.`,
                );
                if (!confirmedPermanent) {
                    return null;
                }
                effectiveUndoable = false;
                deleteResult = await qrs.delete({ undoable: false });
            } else {
                throw error;
            }
        }

        for (const cfg of allConfigs) {
            if (!Array.isArray(cfg.setList)) {
                continue;
            }
            for (let i = cfg.setList.length - 1; i >= 0; i--) {
                const link = cfg.setList[i];
                if (link?.set === qrs || (Boolean(deletedName) && link?.set?.name === deletedName)) {
                    cfg.setList.splice(i, 1);
                }
            }
        }
        this.settings.save();

        if (effectiveUndoable && deleteResult?.trashToken) {
            const trashToken = deleteResult.trashToken;
            showUndoToast({
                message: deletedName ? t`Deleted ${deletedName}` : t`Deleted`,
                onUndo: async () => {
                    try {
                        await flushPendingSettingsSave?.();
                        const restoreResult = await restoreTrashToken(trashToken, { getRequestHeaders });
                        const ops = extractDeltaOperations(restoreResult?.settingsDelta);
                        if (ops.length > 0 && typeof reconcileServerSettingsDelta === 'function') {
                            reconcileServerSettingsDelta(ops);
                        }
                        invalidateResourceReadsByPrefix('/api/quick-replies');

                        qrs.isDeleted = false;
                        if (!QuickReplySet.get(qrs.name)) {
                            if (originalListIndex >= 0) {
                                const insertAt = Math.max(0, Math.min(originalListIndex, QuickReplySet.list.length));
                                QuickReplySet.list.splice(insertAt, 0, qrs);
                            } else {
                                const sortedIdx = QuickReplySet.list.findIndex(
                                    it => it.name.toLowerCase().localeCompare(qrs.name.toLowerCase()) > 0,
                                );
                                if (sortedIdx > -1) {
                                    QuickReplySet.list.splice(sortedIdx, 0, qrs);
                                } else {
                                    QuickReplySet.list.push(qrs);
                                }
                            }
                        }

                        for (const { config, entries } of bindingSnapshots) {
                            if (!Array.isArray(config.setList)) {
                                continue;
                            }
                            const sortedEntries = [...entries].sort((a, b) => a.index - b.index);
                            for (const entry of sortedEntries) {
                                if (config.setList.some(item => item?.set === qrs || item?.set?.name === qrs.name)) {
                                    continue;
                                }
                                const restoredLink = new QuickReplySetLink();
                                restoredLink.set = qrs;
                                restoredLink.isVisible = entry.isVisible;
                                config.hookQuickReplyLink(restoredLink);
                                const restoreIdx = Math.max(0, Math.min(entry.index, config.setList.length));
                                config.setList.splice(restoreIdx, 0, restoredLink);
                            }
                        }
                        this.settings.save();

                        if (this.currentSet) {
                            const hasOption = Array.from(this.currentSet.options).some(opt => opt.value === qrs.name);
                            if (!hasOption) {
                                const opt = document.createElement('option');
                                opt.value = qrs.name;
                                opt.textContent = qrs.name;
                                const nextOpt = Array.from(this.currentSet.options).find(
                                    existing => existing.value.toLowerCase().localeCompare(qrs.name.toLowerCase()) > 0,
                                );
                                if (nextOpt) {
                                    nextOpt.insertAdjacentElement('beforebegin', opt);
                                } else {
                                    this.currentSet.append(opt);
                                }
                            }
                            if (wasSelectedInEditor) {
                                this.currentSet.value = qrs.name;
                            }
                            syncLukerSelect(this.currentSet);
                            if (wasSelectedInEditor && this.dom) {
                                this.onQrSetChange();
                            }
                        }
                        if (this.dom && this.template) {
                            this.prepareGlobalSetList();
                            this.prepareChatSetList();
                            this.prepareCharacterSetList();
                        }
                    } catch (error) {
                        console.error('Failed to restore deleted Quick Reply Set:', error);
                        if (typeof toastr !== 'undefined') {
                            if (error?.status === 409 || error?.code === 'restore_collision') {
                                const conflictName = String(error?.conflicts?.[0]?.target || error?.conflicts?.[0]?.name || '');
                                toastr.error(
                                    conflictName
                                        ? t`Cannot undo deletion because ${conflictName} already exists.`
                                        : t`Cannot undo deletion because a target with the same name already exists.`,
                                );
                            } else if (error?.status === 404 || error?.code === 'trash_not_found') {
                                toastr.error(t`Undo window expired or deleted data is no longer available.`);
                            } else if (error?.status === 503 || error?.code === 'storage_read_only') {
                                toastr.error(t`Storage is currently read-only.`);
                            } else {
                                toastr.error(String(error?.message || t`Undo failed`));
                            }
                        }
                    }
                },
                onCommit: async () => {
                    try {
                        await commitTrashToken(trashToken, { getRequestHeaders });
                    } catch (error) {
                        console.error('Failed to commit deleted Quick Reply Set trash token:', error);
                        if (typeof toastr !== 'undefined') {
                            if (error?.status === 503 || error?.code === 'storage_read_only') {
                                toastr.error(t`Storage is currently read-only.`);
                            } else {
                                toastr.error(String(error?.message || error));
                            }
                        }
                    }
                },
            });
        }

        return deleteResult;
    }

    async renameQrSet() {
        if (!this.currentQrSet || !this.currentQrSet.name) {
            return;
        }
        const newName = await Popup.show.input('Rename Quick Reply Set', 'Enter a new name:', this.currentQrSet.name);
        if (newName && newName.length > 0) {
            if (newName === this.currentQrSet.name) {
                return;
            }
            const existingSet = QuickReplySet.get(newName);
            if (existingSet && existingSet !== this.currentQrSet) {
                toastr.error(`A Quick Reply Set named "${newName}" already exists.`);
                return;
            }
            const oldName = this.currentQrSet.name;
            let renameResult;
            try {
                renameResult = await this.currentQrSet.rename(newName);
            } catch (error) {
                if (!error?.notified && typeof toastr !== 'undefined') {
                    toastr.error(String(error?.message || error));
                }
                return;
            }
            const resolvedNewName = renameResult?.newName || newName;

            for (const cfg of collectAllQrConfigs(this.settings)) {
                cfg.setList?.forEach(link => {
                    if (link?.set?.name === oldName) {
                        link.set.name = resolvedNewName;
                    }
                });
            }
            this.settings.save();

            const option = Array.from(this.currentSet?.options ?? []).find(opt => opt.value === oldName);
            if (option) {
                option.value = resolvedNewName;
                option.textContent = resolvedNewName;
            }

            if (this.currentSet) {
                this.currentSet.value = resolvedNewName;
                syncLukerSelect(this.currentSet);
            }
            this.onQrSetChange();
            this.prepareGlobalSetList();
            this.prepareChatSetList();
            this.prepareCharacterSetList();

            console.info(`Quick Reply Set renamed from "${oldName}" to "${resolvedNewName}".`);
        }
    }

    async addQrSet() {
        const name = await Popup.show.input('Create a new Quick Reply Set', 'Enter a name for the new Quick Reply Set:');
        if (name && name.length > 0) {
            const oldQrs = QuickReplySet.get(name);
            if (oldQrs) {
                const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named "${escapeHtml(name)}" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);
                if (replace) {
                    const idx = QuickReplySet.list.indexOf(oldQrs);
                    await this.doDeleteQrSet(oldQrs, { undoable: false });
                    const qrs = new QuickReplySet();
                    qrs.name = name;
                    qrs.addQuickReply();
                    QuickReplySet.list.splice(idx, 0, qrs);
                    this.rerender();
                    this.currentSet.value = name;
                    syncLukerSelect(this.currentSet);
                    this.onQrSetChange();
                    this.prepareGlobalSetList();
                    this.prepareChatSetList();
                    this.prepareCharacterSetList();
                }
            } else {
                const qrs = new QuickReplySet();
                qrs.name = name;
                qrs.addQuickReply();
                const idx = QuickReplySet.list.findIndex(it => it.name.toLowerCase().localeCompare(name.toLowerCase()) == 1);
                if (idx > -1) {
                    QuickReplySet.list.splice(idx, 0, qrs);
                } else {
                    QuickReplySet.list.push(qrs);
                }
                const opt = document.createElement('option'); {
                    opt.value = qrs.name;
                    opt.textContent = qrs.name;
                    if (idx > -1) {
                        this.currentSet.children[idx].insertAdjacentElement('beforebegin', opt);
                    } else {
                        this.currentSet.append(opt);
                    }
                }
                this.currentSet.value = name;
                syncLukerSelect(this.currentSet);
                this.onQrSetChange();
                this.prepareGlobalSetList();
                this.prepareChatSetList();
                this.prepareCharacterSetList();
            }
        }
    }

    async importQrSet(/**@type {FileList}*/files) {
        for (let i = 0; i < files.length; i++) {
            await this.importSingleQrSet(files.item(i));
        }
    }
    async importSingleQrSet(/**@type {File}*/file) {
        log('FILE', file);
        try {
            const text = await file.text();
            const props = JSON.parse(text);
            if (!Number.isInteger(props.version) || typeof props.name != 'string') {
                toastr.error(`The file "${file.name}" does not appear to be a valid quick reply set.`);
                warn(`The file "${file.name}" does not appear to be a valid quick reply set.`);
            } else {
                /**@type {QuickReplySet}*/
                const qrs = QuickReplySet.from(JSON.parse(JSON.stringify(props)));
                qrs.qrList = props.qrList.map(it => QuickReply.from(it));
                qrs.init();
                const oldQrs = QuickReplySet.get(props.name);
                if (oldQrs) {
                    const replace = await Popup.show.confirm('Replace existing Quick Reply set', `A Quick Reply Set named "${escapeHtml(props.name)}" already exists.<br>Do you want to overwrite the existing Quick Reply Set?<br>The existing set will be deleted. This cannot be undone.`);
                    if (replace) {
                        const idx = QuickReplySet.list.indexOf(oldQrs);
                        await this.doDeleteQrSet(oldQrs, { undoable: false });
                        QuickReplySet.list.splice(idx, 0, qrs);
                        await qrs.save();
                        this.rerender();
                        this.currentSet.value = qrs.name;
                        syncLukerSelect(this.currentSet);
                        this.onQrSetChange();
                        this.prepareGlobalSetList();
                        this.prepareChatSetList();
                        this.prepareCharacterSetList();
                    }
                } else {
                    const idx = QuickReplySet.list.findIndex(it => it.name.toLowerCase().localeCompare(qrs.name.toLowerCase()) == 1);
                    if (idx > -1) {
                        QuickReplySet.list.splice(idx, 0, qrs);
                    } else {
                        QuickReplySet.list.push(qrs);
                    }
                    await qrs.save();
                    const opt = document.createElement('option'); {
                        opt.value = qrs.name;
                        opt.textContent = qrs.name;
                        if (idx > -1) {
                            this.currentSet.children[idx].insertAdjacentElement('beforebegin', opt);
                        } else {
                            this.currentSet.append(opt);
                        }
                    }
                    this.currentSet.value = qrs.name;
                    syncLukerSelect(this.currentSet);
                    this.onQrSetChange();
                    this.prepareGlobalSetList();
                    this.prepareChatSetList();
                    this.prepareCharacterSetList();
                }
            }
        } catch (ex) {
            warn(ex);
            toastr.error(`Failed to import "${file.name}":\n\n${ex.message}`);
        }
    }

    exportQrSet() {
        const blob = new Blob([JSON.stringify(this.currentQrSet)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a'); {
            a.href = url;
            a.download = `${this.currentQrSet.name}.json`;
            a.click();
        }
        URL.revokeObjectURL(url);
    }

    async duplicateQrSet() {
        const newName = await Popup.show.input('Duplicate Quick Reply Set', 'Enter a name for the new Quick Reply Set:', `${this.currentQrSet.name} (Copy)`);
        if (newName && newName.length > 0) {
            const existingSet = QuickReplySet.get(newName);
            if (existingSet) {
                toastr.error(`A Quick Reply Set named "${newName}" already exists.`);
                return;
            }
            const newQrSet = QuickReplySet.from(this.currentQrSet.toJSON());
            newQrSet.name = newName;
            newQrSet.qrList = this.currentQrSet.qrList.map(qr => QuickReply.from(qr.toJSON()));
            newQrSet.init();
            await newQrSet.save();
            const idx = QuickReplySet.list.findIndex(it => it.name.toLowerCase().localeCompare(newName.toLowerCase()) == 1);
            if (idx > -1) {
                QuickReplySet.list.splice(idx, 0, newQrSet);
            } else {
                QuickReplySet.list.push(newQrSet);
            }
            const opt = document.createElement('option'); {
                opt.value = newQrSet.name;
                opt.textContent = newQrSet.name;
                if (idx > -1) {
                    this.currentSet.children[idx].insertAdjacentElement('beforebegin', opt);
                } else {
                    this.currentSet.append(opt);
                }
            }
            this.currentSet.value = newName;
            syncLukerSelect(this.currentSet);
            this.onQrSetChange();
            this.prepareGlobalSetList();
            this.prepareChatSetList();
            this.prepareCharacterSetList();
        }
    }

    selectQrSet(qrs) {
        this.currentSet.value = qrs.name;
        syncLukerSelect(this.currentSet);
        this.onQrSetChange();
    }
}
