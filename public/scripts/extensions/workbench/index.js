// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 工作台扩展入口（manifest loading_order 0，activate 钩子）：
//   - 最先激活：先给「新账号」取样，再发布公开接口 registerExtensionApi('workbench', api)；
//   - 三选一入口（顶栏图标 / 右下角悬浮胶囊 / 仅魔杖菜单与快捷键）动态免刷新切换；
//   - 安全挂载角色卡与世界书原生面板的「AI 帮改」直达按钮。
// 核心代码不导入本扩展的任何文件。

import { entryI18n, entryI18nFormat } from './entry-i18n.js';
import { ensureWorkbenchEntryStyles, removeWorkbenchEntryStyles } from './entry-styles.js';
import { createWorkbenchApi } from './api.js';
import { defaultRegistry, getEntryMode, markFirstRunSimpleDefault, scheduleNotify, setCollapseHandler, setOpenHandler, setPresetPackModalHandler, subscribe } from './registry.js';
import { createQuickSetupPrompt } from './model/quick-setup-modal.js';
import { historyStorage, readSettings, subscribeWorkbenchBindingLifecycle } from './model/workbench-settings.js';
import { registerPostReplaceMergeAction } from './post-replace/merge-action.js';

const MENU_ID = 'luker_workbench_wand_item';
const TOPBAR_HOLDER_ID = 'workbench_topbar_holder';
const TOPBAR_DRAWER_ID = 'workbench_topbar_drawer';
const CARD_AI_BTN_ID = 'workbench_card_ai_btn';
const WORLD_AI_BTN_ID = 'workbench_world_ai_btn';
const PRESET_AI_BTN_ID = 'workbench_preset_ai_btn';

const getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

let handle = null;
let appModulePromise = null;
let mountPromise = null;
let activationGeneration = 0;
let initialized = false;
let boundCtx = null;
let boundAppReady = null;
let boundSettingsUpdated = null;
let boundPresetRefresh = null;
let unsubRegistry = null;
let unsubBindings = null;
let keydownBound = false;
let unregisterQuickSetupPrompt = null;
let syncingEntry = false;

function workbenchSettings() {
    const ext = getContext()?.extensionSettings || {};
    return ext.workbench ?? ext.luker_workbench;
}

function loadAppModule() {
    if (!appModulePromise) {
        appModulePromise = import('./app.js').catch((err) => {
            appModulePromise = null;
            throw err;
        });
    }
    return appModulePromise;
}

function ensureMounted({ collapsed }) {
    if (handle) return Promise.resolve(handle);
    if (mountPromise) return mountPromise;
    const gen = activationGeneration;
    const pending = (async () => {
        try {
            const { ensureWorkbenchStyles, mountWorkbench } = await loadAppModule();
            if (!initialized || gen !== activationGeneration) return null;
            if (handle) return handle;
            ensureWorkbenchStyles();
            handle = mountWorkbench({
                startCollapsed: collapsed,
                onClose: () => { handle = null; },
            });
            return handle;
        } catch (err) {
            if (!initialized || gen !== activationGeneration) return null;
            console.error('[workbench] failed to open', err);
            globalThis.toastr?.error?.(String(err?.message || err), entryI18n('Workbench'));
            return null;
        } finally {
            if (mountPromise === pending) {
                mountPromise = null;
            }
        }
    })();
    mountPromise = pending;
    return pending;
}

async function open(opts = null) {
    const instance = handle || await ensureMounted({ collapsed: false });
    if (!instance || !initialized) return null;
    if (opts && typeof opts === 'object' && Object.keys(opts).length > 0) {
        const res = await instance.open(opts);
        return res ?? { opened: true };
    }
    if (instance.isCollapsed()) {
        instance.expand();
    } else {
        instance.focus?.();
    }
    return instance;
}

async function toggle() {
    if (!handle) return open();
    handle.toggle();
    return handle;
}

function bindActivate(el, handler) {
    el.addEventListener('click', (event) => {
        event.stopPropagation();
        handler();
    });
    el.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            handler();
        }
    });
}

function addMenuItem() {
    if (typeof document === 'undefined') return;
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById(MENU_ID)) return;
    const item = document.createElement('div');
    item.id = MENU_ID;
    item.className = 'list-group-item flex-container flexGap5';
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    const iconEl = document.createElement('div');
    iconEl.className = 'fa-solid fa-table-columns extensionsMenuExtensionButton';
    const label = document.createElement('span');
    label.textContent = entryI18n('Workbench');
    item.append(iconEl, label);
    bindActivate(item, () => open());
    menu.appendChild(item);
}

function addTopbarButton() {
    if (typeof document === 'undefined') return false;
    const holder = document.getElementById('top-settings-holder');
    if (!holder) return false;
    if (document.getElementById(TOPBAR_DRAWER_ID)) return true;
    const drawer = document.createElement('div');
    drawer.id = TOPBAR_HOLDER_ID;
    drawer.className = 'drawer wb-topbar-drawer';
    const header = document.createElement('div');
    header.className = 'drawer-header';
    const btn = document.createElement('div');
    btn.id = TOPBAR_DRAWER_ID;
    btn.className = 'drawer-icon fa-solid fa-table-columns fa-fw closedIcon';
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    const tip = entryI18n('Workbench');
    btn.title = tip;
    btn.setAttribute('aria-label', tip);
    bindActivate(btn, () => toggle());
    header.appendChild(btn);
    drawer.appendChild(header);
    holder.appendChild(drawer);
    return true;
}

function removeTopbarButton() {
    if (typeof document === 'undefined') return;
    document.getElementById(TOPBAR_HOLDER_ID)?.remove();
    document.getElementById(TOPBAR_DRAWER_ID)?.remove();
}

function createNativeAiButton(id, label, onActivate) {
    const btn = document.createElement('div');
    btn.id = id;
    btn.className = 'menu_button wb-native-ai-btn';
    btn.tabIndex = 0;
    btn.setAttribute('role', 'button');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    const iconEl = document.createElement('i');
    iconEl.className = 'fa-solid fa-wand-magic-sparkles';
    iconEl.setAttribute('aria-hidden', 'true');
    const textEl = document.createElement('span');
    textEl.textContent = 'AI';
    btn.append(iconEl, textEl);
    bindActivate(btn, onActivate);
    return btn;
}

function readSelectedWorldBookName() {
    if (typeof document === 'undefined') return '';
    const sel = document.getElementById('world_editor_select');
    if (!sel || String(sel.value || '').trim() === '') return '';
    const opt = sel.selectedOptions?.[0];
    return String(opt?.textContent || '').trim();
}

/** 在原生角色卡、世界书与 OpenAI 预设工具栏安全注入「AI 帮改」直达按钮（幂等，不修改 index.html）。 */
function addNativeAiButtons() {
    if (typeof document === 'undefined') return;
    const cardBar = document.querySelector('#form_create .form_create_bottom_buttons_block');
    if (cardBar && !document.getElementById(CARD_AI_BTN_ID)) {
        cardBar.appendChild(createNativeAiButton(
            CARD_AI_BTN_ID,
            entryI18n('Edit character card with AI'),
            () => open({
                page: 'ask',
                ws: 'card',
                chrome: 'focused',
                returnTo: {
                    label: entryI18n('Back to character card'),
                    drawerIconId: 'rightNavDrawerIcon',
                },
            }),
        ));
    }

    const worldBar = document.querySelector('.world_popup_primary_actions');
    if (worldBar && !document.getElementById(WORLD_AI_BTN_ID)) {
        worldBar.appendChild(createNativeAiButton(
            WORLD_AI_BTN_ID,
            entryI18n('Edit world book with AI'),
            () => {
                const bookName = readSelectedWorldBookName();
                return open({
                    page: 'ask',
                    ws: 'world',
                    ...(bookName ? { draft: entryI18nFormat('Inspect world book "${0}" and help me edit it: ', bookName) } : {}),
                    chrome: 'focused',
                    returnTo: {
                        label: entryI18n('Back to world book'),
                        drawerIconId: 'WIDrawerIcon',
                    },
                });
            },
        ));
    }

    const presetBar = document.querySelector('#openai_api-presets .preset_manager_select_actions');
    if (presetBar && !document.getElementById(PRESET_AI_BTN_ID)) {
        presetBar.appendChild(createNativeAiButton(
            PRESET_AI_BTN_ID,
            entryI18n('Edit preset with AI'),
            () => open({
                page: 'ask',
                ws: 'preset',
                chrome: 'focused',
                returnTo: {
                    label: entryI18n('Back to preset'),
                    drawerIconId: 'ai-config-button',
                },
            }),
        ));
    }
}

function hotkeyOn() {
    return (workbenchSettings()?.hotkey ?? 'alt+w') === 'alt+w';
}

function onKeydown(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.code !== 'KeyW') return;
    if (!hotkeyOn()) return;
    event.preventDefault();
    toggle();
}

/** 按当前 entryMode（topbar / pill / menu）即时挂载或卸载入口，免刷新生效。 */
function syncEntrySurfaces({ refreshHandle = true } = {}) {
    if (syncingEntry) return undefined;
    syncingEntry = true;
    try {
        addMenuItem();
        addNativeAiButtons();
        const mode = getEntryMode();
        if (mode === 'topbar') {
            addTopbarButton();
            if (refreshHandle) handle?.refresh?.();
            return undefined;
        }
        if (mode === 'pill') {
            removeTopbarButton();
            if (!handle) {
                return ensureMounted({ collapsed: true });
            }
            if (refreshHandle) {
                handle.refresh?.();
            }
            return undefined;
        }
        removeTopbarButton();
        if (refreshHandle) handle?.refresh?.();
        return undefined;
    } finally {
        syncingEntry = false;
    }
}

/**
 * manifest `activate` 钩子。工作台 loading_order 为 0，单独成组、最先激活：
 * 此时设置已加载，其他扩展的脚本都还没运行，因此新账号探测一定早于任何扩展写默认值。
 */
export function activate() {
    if (initialized) return deactivate;
    const ctx = getContext();
    if (!ctx) return deactivate;
    boundCtx = ctx;

    const { eventSource, eventTypes } = ctx;
    markFirstRunSimpleDefault(ctx);
    readSettings(ctx);
    ctx.registerExtensionApi?.('workbench', createWorkbenchApi(defaultRegistry));

    activationGeneration += 1;
    initialized = true;
    registerPostReplaceMergeAction(ctx, {
        getContext,
        recordHistory: (entry) => {
            if (handle) return handle.history?.record?.(entry);
            return ensureMounted({ collapsed: true }).then((instance) => instance?.history?.record?.(entry));
        },
    });
    unregisterQuickSetupPrompt?.();
    unregisterQuickSetupPrompt = typeof ctx.registerStartupOnboardingPrompt === 'function'
        ? ctx.registerStartupOnboardingPrompt(createQuickSetupPrompt({
            getContext,
            getRegistry: () => defaultRegistry,
            getAppHistory: () => handle?.history ?? null,
            historyStorage: () => historyStorage(),
            onApplied: (res) => {
                defaultRegistry.notify?.();
                handle?.reload?.();
                const bundleLabel = res?.bundleTitle || (res?.bundle?.titleKey ? entryI18n(res.bundle.titleKey) : '');
                if (bundleLabel) {
                    globalThis.toastr?.success?.(
                        entryI18nFormat('Applied "${0}"', bundleLabel),
                        entryI18n('Quick Setup'),
                    );
                }
            },
        }))
        : null;
    ensureWorkbenchEntryStyles();

    if (typeof document !== 'undefined' && !keydownBound) {
        document.addEventListener('keydown', onKeydown);
        keydownBound = true;
    }

    setOpenHandler((opts) => open(opts));
    setPresetPackModalHandler(async (opts = {}) => {
        const instance = handle || await ensureMounted({ collapsed: true });
        if (!instance || !initialized || typeof instance.openPresetPackModal !== 'function') return null;
        return instance.openPresetPackModal(opts);
    });
    setCollapseHandler(() => {
        if (!handle || handle.isCollapsed?.()) return false;
        handle.collapse?.();
        return true;
    });
    unsubRegistry = subscribe(() => syncEntrySurfaces({ refreshHandle: false }));
    unsubBindings?.();
    unsubBindings = subscribeWorkbenchBindingLifecycle(ctx, defaultRegistry);
    syncEntrySurfaces();

    if (eventSource && eventTypes?.APP_READY) {
        boundAppReady = () => syncEntrySurfaces();
        eventSource.on(eventTypes.APP_READY, boundAppReady);
    }
    if (eventSource && eventTypes?.SETTINGS_UPDATED) {
        boundSettingsUpdated = () => {
            if (syncingEntry) return;
            scheduleNotify();
        };
        eventSource.on(eventTypes.SETTINGS_UPDATED, boundSettingsUpdated);
    }
    if (eventSource) {
        boundPresetRefresh = () => addNativeAiButtons();
        for (const evt of [eventTypes?.PRESET_CHANGED, eventTypes?.PRESET_RENAMED, eventTypes?.PRESET_DELETED]) {
            if (evt) eventSource.on(evt, boundPresetRefresh);
        }
    }
    return deactivate;
}

export function deactivate() {
    const ctx = boundCtx || getContext();
    if (boundAppReady && ctx?.eventSource && ctx?.eventTypes?.APP_READY) {
        ctx.eventSource.off?.(ctx.eventTypes.APP_READY, boundAppReady);
    }
    boundAppReady = null;
    if (boundSettingsUpdated && ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
        ctx.eventSource.off?.(ctx.eventTypes.SETTINGS_UPDATED, boundSettingsUpdated);
    }
    boundSettingsUpdated = null;
    if (boundPresetRefresh && ctx?.eventSource) {
        for (const evt of [ctx?.eventTypes?.PRESET_CHANGED, ctx?.eventTypes?.PRESET_RENAMED, ctx?.eventTypes?.PRESET_DELETED]) {
            if (evt) ctx.eventSource.off?.(evt, boundPresetRefresh);
        }
    }
    boundPresetRefresh = null;
    boundCtx = null;
    unsubRegistry?.();
    unsubRegistry = null;
    unsubBindings?.();
    unsubBindings = null;
    if (typeof document !== 'undefined' && keydownBound) {
        document.removeEventListener('keydown', onKeydown);
        keydownBound = false;
    }
    if (typeof document !== 'undefined') {
        document.getElementById(MENU_ID)?.remove();
        removeTopbarButton();
        document.getElementById(CARD_AI_BTN_ID)?.remove();
        document.getElementById(WORLD_AI_BTN_ID)?.remove();
        document.getElementById(PRESET_AI_BTN_ID)?.remove();
        removeWorkbenchEntryStyles();
    }
    setOpenHandler(null);
    setPresetPackModalHandler(null);
    setCollapseHandler(null);
    unregisterQuickSetupPrompt?.();
    unregisterQuickSetupPrompt = null;
    activationGeneration += 1;
    mountPromise = null;
    handle?.close?.();
    handle = null;
    initialized = false;
    syncingEntry = false;
}
