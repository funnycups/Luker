// SPDX-License-Identifier: AGPL-3.0-or-later

import { registerLensSharedLocaleData } from '../../../lens-shared/locale-data.js';
import { getImageActivityStore } from '../activity.js';
import { i18n } from './i18n.js';
import { createSdAskProvider, createSdSuggestRuleProvider } from './providers.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { getSdSettingsStore } from '../settings-store.js';

let activeUnregisters = [];
let currentWorkspace = null;

/**
 * Lazily loads `./app.js` and mounts the Image Studio UI while returning a
 * synchronous workspace view handle compatible with Workbench and workspace-popup.
 * @param {object} mountArgs
 */
function mountSdLensLazy(mountArgs) {
    let inner = null;
    let destroyed = false;
    let hidden = false;
    let pendingOpts = mountArgs.opts || {};
    let pendingSnapshot = false;

    void import('./app.js')
        .then(({ mountSdLens }) => {
            if (destroyed) return;
            inner = mountSdLens({
                ...mountArgs,
                opts: pendingOpts,
            });
            if (hidden) {
                inner?.hide?.();
            }
            if (pendingSnapshot) {
                pendingSnapshot = false;
                inner?.onSnapshot?.();
            }
        })
        .catch((error) => {
            if (destroyed) return;
            console.error('[sd/lens] Failed to load Image Studio UI:', error);
            const message = String(error?.message || error);
            if (typeof mountArgs.hostApp?.toast === 'function') {
                mountArgs.hostApp.toast(message, { error: true });
            } else {
                globalThis.toastr?.error?.(message, i18n('Image Generation'));
            }
        });

    return {
        show(showOpts = {}) {
            hidden = false;
            pendingOpts = showOpts || {};
            inner?.show?.(pendingOpts);
        },
        hide() {
            hidden = true;
            inner?.hide?.();
        },
        update(nextOpts = {}) {
            pendingOpts = nextOpts || {};
            inner?.update?.(pendingOpts);
        },
        onSnapshot() {
            if (inner) {
                inner.onSnapshot?.();
            } else {
                pendingSnapshot = true;
            }
        },
        onEscape: () => (inner ? Boolean(inner.onEscape?.()) : false),
        unsavedCount: () => (inner ? Number(inner.unsavedCount?.() || 0) : 0),
        destroy() {
            destroyed = true;
            inner?.destroy?.();
            inner = null;
        },
    };
}

/** The image studio workspace created by the last `initSdLens` call. */
export function getSdWorkspace() {
    return currentWorkspace;
}

// 判断图像生成或 AI 插图任一核心入口是否处于启用状态
function isSdFeatureActive(sdSettings) {
    if (!sdSettings || typeof sdSettings !== 'object') {
        return false;
    }
    return Boolean(
        sdSettings.illustration?.enabled
        || sdSettings.function_tool
        || sdSettings.interactive_mode,
    );
}

export function initSdLens({
    getContext = () => globalThis.Luker?.getContext?.(),
    imageService = null,
    getRunStore = null,
} = {}) {
    const ctx = getContext?.();
    const { addLocaleData } = ctx || {};
    const workbench = getWorkbenchApi(ctx);

    if (typeof addLocaleData === 'function') {
        registerLensSharedLocaleData(addLocaleData);
    }

    for (const unreg of activeUnregisters.splice(0)) {
        unreg?.();
    }

    // 当用户在当前会话奶人版下主动点击「在工作台中打开画室」等直达入口时，
    // 即使尚未勾选插图开关也临时放行展示；一旦任一 SD 开关由开启变为全部关闭，自动清除该放行标记防止门控黏死。
    let openedInSession = false;
    let lastFeatureActive = isSdFeatureActive(ctx?.extensionSettings?.sd);

    const resolveUiMode = (currentCtx) => (
        getWorkbenchApi(currentCtx)?.getUiMode?.()
        ?? 'advanced'
    );

    const syncFeatureTransition = (sdSettings) => {
        const featureActive = isSdFeatureActive(sdSettings);
        if (lastFeatureActive && !featureActive && openedInSession) {
            openedInSession = false;
        }
        lastFeatureActive = featureActive;
        return featureActive;
    };

    const resolveSdEnabled = (liveCtx = null) => {
        const currentCtx = liveCtx || getContext?.();
        const sdSettings = currentCtx?.extensionSettings?.sd;
        const featureActive = syncFeatureTransition(sdSettings);
        if (featureActive || openedInSession) {
            return true;
        }
        if (resolveUiMode(currentCtx) === 'advanced') {
            return true;
        }
        return false;
    };

    const resolveRunStore = typeof getRunStore === 'function'
        ? getRunStore
        : () => {
            try {
                return getImageActivityStore();
            } catch {
                return null;
            }
        };

    const notifyIfChanged = (() => {
        let lastActive = resolveSdEnabled(ctx);
        return (force = false) => {
            const currentCtx = getContext?.();
            const nextActive = resolveSdEnabled(currentCtx);
            if (force || nextActive !== lastActive) {
                lastActive = nextActive;
                getWorkbenchApi(currentCtx)?.notify?.();
            }
        };
    })();

    const markSessionOpened = ({ fromExplicitButton = false } = {}) => {
        const currentCtx = getContext?.();
        const featureActive = syncFeatureTransition(currentCtx?.extensionSettings?.sd);
        // 仅当 SD 开关均关闭、且处于奶人版（或显式点击抽屉内直达按钮）时才记录会话放行，
        // 避免高级版正常浏览工作区或开关已开启时留下黏死的 openedInSession 标记。
        if (featureActive) {
            return;
        }
        if (!fromExplicitButton && resolveUiMode(currentCtx) === 'advanced') {
            return;
        }
        if (!openedInSession) {
            openedInSession = true;
            notifyIfChanged(true);
        }
    };

    // The studio workspace: registered with the Workbench, or opened in a
    // popup from the native settings when the Workbench is unavailable.
    const workspace = {
        id: 'sd',
        get title() { return i18n('Image Generation'); },
        icon: 'image',
        order: 30,
        tone: 'sd',
        flush: true,
        isEnabled: resolveSdEnabled,
        mount(container, { app: hostApp, opts } = {}) {
            markSessionOpened();
            return mountSdLensLazy({
                container,
                hostApp,
                opts,
                getContext,
                getRunStore: resolveRunStore,
                imageService,
            });
        },
    };
    currentWorkspace = workspace;

    if (workbench) {
        if (typeof workbench.registerWorkspace === 'function') {
            activeUnregisters.push(workbench.registerWorkspace(workspace));
        }
        if (typeof workbench.registerAskProvider === 'function') {
            const askProvider = Object.assign(
                createSdAskProvider(getContext),
                { isEnabled: resolveSdEnabled },
            );
            activeUnregisters.push(workbench.registerAskProvider(askProvider));
        }
        if (typeof workbench.registerSuggestRuleProvider === 'function') {
            const suggestProvider = Object.assign(
                createSdSuggestRuleProvider(getContext),
                { isEnabled: resolveSdEnabled },
            );
            activeUnregisters.push(workbench.registerSuggestRuleProvider(suggestProvider));
        }

        // 监听设置变更与 SD 抽屉内开关/直达画室按钮，即时通知工作台刷新门控状态
        const offStore = getSdSettingsStore()?.subscribe?.(() => notifyIfChanged(false));
        if (typeof offStore === 'function') activeUnregisters.push(offStore);
        const eventSource = ctx?.eventSource;
        const settingsUpdatedEvent = ctx?.eventTypes?.SETTINGS_UPDATED;
        if (eventSource && settingsUpdatedEvent && typeof eventSource.on === 'function') {
            const onSettingsUpdated = () => notifyIfChanged(false);
            eventSource.on(settingsUpdatedEvent, onSettingsUpdated);
            activeUnregisters.push(() => {
                if (typeof eventSource.removeListener === 'function') {
                    eventSource.removeListener(settingsUpdatedEvent, onSettingsUpdated);
                } else if (typeof eventSource.off === 'function') {
                    eventSource.off(settingsUpdatedEvent, onSettingsUpdated);
                }
            });
        }

        if (typeof document !== 'undefined' && typeof AbortController !== 'undefined') {
            const ac = new AbortController();
            const toggleIds = new Set([
                'sd_function_tool',
                'sd_interactive_mode',
            ]);
            const openButtonIds = new Set([
                'sd_open_workbench_studio',
                'sd_comfy_iterate_workflow',
            ]);
            const onToggleEvent = (event) => {
                const targetEl = event?.target;
                const id = targetEl?.id || '';
                if (!toggleIds.has(id)) return;
                // 等待同事件循环中的 SD 处理器先写入 extension_settings.sd，再通知工作台刷新
                setTimeout(() => notifyIfChanged(false), 0);
            };
            const onClickCapture = (event) => {
                const el = event?.target instanceof Element
                    ? event.target.closest('#sd_open_workbench_studio, #sd_comfy_iterate_workflow')
                    : null;
                if (el && openButtonIds.has(el.id)) {
                    markSessionOpened({ fromExplicitButton: true });
                }
            };
            document.addEventListener('change', onToggleEvent, { signal: ac.signal });
            document.addEventListener('input', onToggleEvent, { signal: ac.signal });
            document.addEventListener('click', onClickCapture, { capture: true, signal: ac.signal });
            activeUnregisters.push(() => ac.abort());
        }
    }

    return () => {
        for (const unreg of activeUnregisters.splice(0)) {
            unreg?.();
        }
    };
}
