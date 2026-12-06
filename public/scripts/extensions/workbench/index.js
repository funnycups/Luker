// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 工作台扩展入口（manifest loading_order 0，activate 钩子）：
//   - 最先激活：先给「新账号」取样，再发布公开接口 registerExtensionApi('workbench', api)；
//   - 三选一入口（顶栏图标 / 右下角悬浮胶囊 / 仅魔杖菜单与快捷键）动态免刷新切换；
//   - 安全挂载角色卡与世界书原生面板的「AI 帮改」直达按钮。
// 核心代码不导入本扩展的任何文件。

import { i18n, i18nFormat } from './i18n.js';
import { registerWorkbenchLocaleData } from './locale-data.js';
import { createWorkbenchApi } from './api.js';
import { defaultRegistry, getEntryMode, notify, setOpenHandler, subscribe } from './registry.js';
import { ensureWorkbenchStyles, mountWorkbench } from './app.js';
import { registerBuiltinTargets } from './targets/index.js';
import { probeFreshAccount, seedDefaultBundleIfFresh, syncCardProfileOnSwitch } from './model/simple-state.js';

const MENU_ID = 'luker_workbench_wand_item';
const TOPBAR_HOLDER_ID = 'workbench_topbar_holder';
const TOPBAR_DRAWER_ID = 'workbench_topbar_drawer';
const CARD_AI_BTN_ID = 'workbench_card_ai_btn';
const WORLD_AI_BTN_ID = 'workbench_world_ai_btn';

const getContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

let handle = null;
let initialized = false;
let boundAppReady = null;
let boundSettingsUpdated = null;
let unsubRegistry = null;
let keydownBound = false;
let unregisterBuiltinTargets = null;
let syncingEntry = false;
let boundChatChanged = null;
let freshAccountProbe = null;

function workbenchSettings() {
    const ext = getContext()?.extensionSettings || {};
    return ext.workbench ?? ext.luker_workbench;
}

function mount({ collapsed }) {
    if (handle) return handle;
    try {
        ensureWorkbenchStyles();
        handle = mountWorkbench({
            startCollapsed: collapsed,
            onClose: () => { handle = null; },
        });
        return handle;
    } catch (err) {
        console.error('[workbench] failed to open', err);
        globalThis.toastr?.error?.(String(err?.message || err), i18n('Workbench'));
        return null;
    }
}

async function open(opts = null) {
    const instance = handle || mount({ collapsed: false });
    if (!instance) return null;
    if (opts && typeof opts === 'object' && Object.keys(opts).length > 0) {
        await instance.open(opts);
    } else if (instance.isCollapsed()) {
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
    label.textContent = i18n('Workbench');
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
    const tip = i18n('Workbench');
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

/** 在原生角色卡与世界书工具栏安全注入「AI 帮改」直达按钮（幂等，不修改 index.html）。 */
function addNativeAiButtons() {
    if (typeof document === 'undefined') return;
    const cardBar = document.querySelector('#form_create .form_create_bottom_buttons_block');
    if (cardBar && !document.getElementById(CARD_AI_BTN_ID)) {
        cardBar.appendChild(createNativeAiButton(
            CARD_AI_BTN_ID,
            i18n('Edit character card with AI'),
            () => open({
                page: 'ai',
                ws: 'card',
                scope: 'character',
                chrome: 'focused',
                returnTo: {
                    label: i18n('Back to character card'),
                    drawerIconId: 'rightNavDrawerIcon',
                },
            }),
        ));
    }

    const worldBar = document.querySelector('.world_popup_primary_actions');
    if (worldBar && !document.getElementById(WORLD_AI_BTN_ID)) {
        worldBar.appendChild(createNativeAiButton(
            WORLD_AI_BTN_ID,
            i18n('Edit world book with AI'),
            () => {
                const bookName = readSelectedWorldBookName();
                return open({
                    page: 'ai',
                    ws: 'world',
                    ...(bookName ? { scope: 'global', launch: { bookName } } : {}),
                    chrome: 'focused',
                    returnTo: {
                        label: i18n('Back to world book'),
                        drawerIconId: 'WIDrawerIcon',
                    },
                });
            },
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
function syncEntrySurfaces() {
    if (syncingEntry) return;
    syncingEntry = true;
    try {
        addMenuItem();
        addNativeAiButtons();
        const mode = getEntryMode();
        if (mode === 'topbar') {
            const mountedTopbar = addTopbarButton();
            if (!mountedTopbar && workbenchSettings()?.pill === true && !handle) {
                mount({ collapsed: true });
            }
            handle?.refresh?.();
        } else if (mode === 'pill') {
            removeTopbarButton();
            if (!handle) {
                mount({ collapsed: true });
            } else {
                handle.refresh?.();
            }
        } else {
            removeTopbarButton();
            handle?.refresh?.();
        }
    } finally {
        syncingEntry = false;
    }
}

/**
 * manifest `activate` 钩子。工作台 loading_order 为 0，单独成组、最先激活：
 * 此时设置已加载，其他扩展的脚本都还没运行，因此新账号探测一定早于任何扩展写默认值。
 */
export function activate() {
    if (initialized) return;
    const ctx = getContext();
    if (!ctx) return;

    const { addLocaleData, eventSource, eventTypes } = ctx;
    // 第一件事：取样「新账号」特征（必须早于任何扩展写入默认值）
    freshAccountProbe = probeFreshAccount(ctx.extensionSettings, {
        remember: true,
        settingsReady: ctx.settingsReady !== false,
    });
    ctx.registerExtensionApi?.('workbench', createWorkbenchApi(defaultRegistry));
    if (typeof addLocaleData === 'function') {
        registerWorkbenchLocaleData(addLocaleData);
    }

    initialized = true;
    unregisterBuiltinTargets?.();
    unregisterBuiltinTargets = registerBuiltinTargets();
    ensureWorkbenchStyles();
    addMenuItem();
    addNativeAiButtons();

    if (typeof document !== 'undefined' && !keydownBound) {
        document.addEventListener('keydown', onKeydown);
        keydownBound = true;
    }

    setOpenHandler((opts) => open(opts));
    unsubRegistry = subscribe(() => syncEntrySurfaces());

    if (eventSource && eventTypes?.APP_READY) {
        boundAppReady = async () => {
            const liveCtx = getContext();
            try {
                // 判定用的是 activate 时取到的启动快照；此时各扩展已注册声明，可读取各自的 wasConfiguredAtStartup
                if (await seedDefaultBundleIfFresh(liveCtx, freshAccountProbe)) notify();
            } catch (err) {
                console.error('[workbench] failed to apply the default setup for a new account', err);
            }
            try {
                // 刷新后停在欢迎首页（未触发 CHAT_CHANGED）时，对齐当前无卡状态回全局方案
                if ((await syncCardProfileOnSwitch(liveCtx)).switched) notify();
            } catch (err) {
                console.error('[workbench] failed to align per-card setup on ready', err);
            }
            syncEntrySurfaces();
        };
        eventSource.on(eventTypes.APP_READY, boundAppReady);
    }
    if (eventSource && eventTypes?.CHAT_CHANGED) {
        boundChatChanged = async () => {
            try {
                const res = await syncCardProfileOnSwitch(getContext());
                if (res.switched) {
                    notify();
                    const msg = res.to === 'card'
                        ? i18nFormat('Switched to the setup remembered for "${0}"', res.name)
                        : i18n('Switched back to the shared setup');
                    globalThis.toastr?.info?.(msg, i18n('Simple Home'));
                }
            } catch (err) {
                console.error('[workbench] failed to switch the per-card setup', err);
            }
        };
        eventSource.on(eventTypes.CHAT_CHANGED, boundChatChanged);
    }
    if (eventSource && eventTypes?.SETTINGS_UPDATED) {
        boundSettingsUpdated = () => {
            if (syncingEntry) return;
            syncEntrySurfaces();
            notify();
        };
        eventSource.on(eventTypes.SETTINGS_UPDATED, boundSettingsUpdated);
    }
}

export function resetWorkbenchForTest() {
    const ctx = getContext();
    if (boundAppReady && ctx?.eventSource && ctx?.eventTypes?.APP_READY) {
        ctx.eventSource.off?.(ctx.eventTypes.APP_READY, boundAppReady);
    }
    boundAppReady = null;
    if (boundSettingsUpdated && ctx?.eventSource && ctx?.eventTypes?.SETTINGS_UPDATED) {
        ctx.eventSource.off?.(ctx.eventTypes.SETTINGS_UPDATED, boundSettingsUpdated);
    }
    boundSettingsUpdated = null;
    if (boundChatChanged && ctx?.eventSource && ctx?.eventTypes?.CHAT_CHANGED) {
        ctx.eventSource.off?.(ctx.eventTypes.CHAT_CHANGED, boundChatChanged);
    }
    boundChatChanged = null;
    freshAccountProbe = null;
    unsubRegistry?.();
    unsubRegistry = null;
    if (typeof document !== 'undefined' && keydownBound) {
        document.removeEventListener('keydown', onKeydown);
        keydownBound = false;
    }
    if (typeof document !== 'undefined') {
        document.getElementById(MENU_ID)?.remove();
        removeTopbarButton();
        document.getElementById(CARD_AI_BTN_ID)?.remove();
        document.getElementById(WORLD_AI_BTN_ID)?.remove();
    }
    setOpenHandler(null);
    unregisterBuiltinTargets?.();
    unregisterBuiltinTargets = null;
    handle?.close?.();
    handle = null;
    initialized = false;
    syncingEntry = false;
}
