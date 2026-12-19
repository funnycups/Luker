// SPDX-License-Identifier: AGPL-3.0-or-later

import { t } from '../i18n.js';

export function isRunningInLukerAndroidApp(win = globalThis.window) {
    return typeof win !== 'undefined'
        && win !== null
        && typeof win.LukerAndroid === 'object';
}

export function isRunningInLukerHarmonyApp(win = globalThis.window) {
    return typeof win !== 'undefined'
        && win !== null
        && typeof win.LukerHarmony === 'object'
        && win.LukerHarmony !== null;
}

export function canUseNativeImmersiveBridge(win = globalThis.window) {
    if (isRunningInLukerAndroidApp(win)
        && typeof win.LukerAndroid?.setImmersiveModeEnabled === 'function') {
        return true;
    }
    return isRunningInLukerHarmonyApp(win)
        && typeof win.LukerHarmony?.setImmersiveModeEnabled === 'function';
}

export function setElementStylePriority(element, property, value, priority = '') {
    const htmlElementCtor = globalThis.HTMLElement;
    if (!htmlElementCtor || !(element instanceof htmlElementCtor)) {
        return;
    }
    if (value === null || value === undefined || value === '') {
        element.style.removeProperty(property);
        return;
    }
    element.style.setProperty(property, String(value), priority);
}

export function getFullscreenElement(doc = globalThis.document, { win = globalThis.window, androidFullscreenElement = undefined } = {}) {
    if (isRunningInLukerAndroidApp(win) && androidFullscreenElement !== undefined) {
        return androidFullscreenElement;
    }
    if (!doc) {
        return null;
    }
    return doc.fullscreenElement
        || doc.webkitFullscreenElement
        || doc.mozFullScreenElement
        || doc.msFullscreenElement
        || null;
}

export function canUseFullscreenApi(doc = globalThis.document, win = globalThis.window) {
    if (isRunningInLukerAndroidApp(win) || isRunningInLukerHarmonyApp(win)) {
        return false;
    }

    if (!doc || !doc.documentElement) {
        return false;
    }
    const root = /** @type {any} */ (doc.documentElement);
    return Boolean(
        doc.fullscreenEnabled
        || doc.webkitFullscreenEnabled
        || doc.mozFullScreenEnabled
        || doc.msFullscreenEnabled
        || typeof root.requestFullscreen === 'function'
        || typeof root.webkitRequestFullscreen === 'function'
        || typeof root.mozRequestFullScreen === 'function'
        || typeof root.msRequestFullscreen === 'function',
    );
}

function definePropertyIfPossible(target, propertyName, descriptor) {
    if (!target) {
        return;
    }
    try {
        Object.defineProperty(target, propertyName, descriptor);
    } catch {
        // Ignore non-configurable built-ins on some WebView builds.
    }
}

function overrideMethodIfPossible(target, methodName, replacement) {
    if (!target || typeof replacement !== 'function') {
        return;
    }
    try {
        Object.defineProperty(target, methodName, {
            configurable: true,
            writable: true,
            value: replacement,
        });
    } catch {
        // Ignore non-configurable built-ins on some WebView builds.
    }
}

export function createNativeMobileShellController(host) {
    const getWindow = () => host.windowObj ?? globalThis.window;
    const getDocument = () => host.documentObj ?? globalThis.document;
    const getElementProto = () => host.ElementCtor?.prototype ?? globalThis.Element?.prototype;
    const getEventCtor = () => host.EventCtor ?? globalThis.Event;
    const getKeyboardEventCtor = () => host.KeyboardEventCtor ?? globalThis.KeyboardEvent;
    const getJQuery = () => host.$ ?? globalThis.$;

    let isImmersiveModeEnabled = false;
    let immersiveModeUsesFullscreen = false;
    let androidFullscreenShimInstalled = false;
    let androidFullscreenElement = null;

    function getCurrentFullscreenElement() {
        return getFullscreenElement(getDocument(), {
            win: getWindow(),
            androidFullscreenElement,
        });
    }

    function applyImmersiveLayoutOverrides(enabled) {
        const win = getWindow();
        if (!isRunningInLukerAndroidApp(win) && !isRunningInLukerHarmonyApp(win)) {
            return;
        }
        const doc = getDocument();
        const sheld = doc.getElementById('sheld');
        const chatContainer = doc.getElementById('chat');
        const shouldEnable = Boolean(enabled);
        if (shouldEnable) {
            setElementStylePriority(sheld, 'top', '0', 'important');
            setElementStylePriority(sheld, 'height', 'calc(var(--doc-height) - 1px)', 'important');
            setElementStylePriority(sheld, 'max-height', 'calc(var(--doc-height) - 1px)', 'important');
            setElementStylePriority(chatContainer, 'max-height', 'calc(var(--doc-height) - var(--bottomFormBlockSize))', 'important');
            return;
        }
        setElementStylePriority(sheld, 'top', '');
        setElementStylePriority(sheld, 'height', '');
        setElementStylePriority(sheld, 'max-height', '');
        setElementStylePriority(chatContainer, 'max-height', '');
    }

    function syncNativeImmersiveMode(enabled, source = 'user') {
        const win = getWindow();
        if (!canUseNativeImmersiveBridge(win)) {
            return;
        }
        try {
            if (isRunningInLukerAndroidApp(win)) {
                const bridge = win.LukerAndroid;
                const resolvedSource = String(source || 'user');
                if (typeof bridge.setImmersiveModeEnabledWithSource === 'function') {
                    bridge.setImmersiveModeEnabledWithSource(Boolean(enabled), resolvedSource);
                    return;
                }
                bridge.setImmersiveModeEnabled(Boolean(enabled));
                return;
            }
            win.LukerHarmony.setImmersiveModeEnabled(Boolean(enabled));
        } catch (error) {
            console.warn('Failed to sync native immersive mode', error);
        }
    }

    function dispatchFullscreenChangeEvent() {
        const doc = getDocument();
        const EventCtor = getEventCtor();
        const eventNames = [
            'fullscreenchange',
            'webkitfullscreenchange',
            'mozfullscreenchange',
            'MSFullscreenChange',
        ];
        for (const name of eventNames) {
            doc.dispatchEvent(new EventCtor(name));
        }
    }

    function setAndroidFullscreenState(enabled, element = null) {
        if (!isRunningInLukerAndroidApp(getWindow())) {
            return;
        }
        const doc = getDocument();
        const nextElement = enabled ? (element || doc.documentElement) : null;
        const changed = androidFullscreenElement !== nextElement;
        androidFullscreenElement = nextElement;
        if (changed) {
            dispatchFullscreenChangeEvent();
        }
    }

    function installAndroidFullscreenApiShim() {
        if (!isRunningInLukerAndroidApp(getWindow()) || androidFullscreenShimInstalled) {
            return;
        }

        androidFullscreenShimInstalled = true;
        const doc = /** @type {any} */ (getDocument());
        const elementProto = /** @type {any} */ (getElementProto());

        const requestShim = function () {
            setAndroidFullscreenState(true, this);
            void setImmersiveMode(true, { useFullscreen: false, source: 'fullscreen_api' });
            return Promise.resolve();
        };

        const exitShim = function () {
            setAndroidFullscreenState(false, null);
            void setImmersiveMode(false, { useFullscreen: false, source: 'fullscreen_api' });
            return Promise.resolve();
        };

        overrideMethodIfPossible(elementProto, 'requestFullscreen', requestShim);
        overrideMethodIfPossible(elementProto, 'webkitRequestFullscreen', requestShim);
        overrideMethodIfPossible(elementProto, 'mozRequestFullScreen', requestShim);
        overrideMethodIfPossible(elementProto, 'msRequestFullscreen', requestShim);

        overrideMethodIfPossible(doc, 'exitFullscreen', exitShim);
        overrideMethodIfPossible(doc, 'webkitExitFullscreen', exitShim);
        overrideMethodIfPossible(doc, 'mozCancelFullScreen', exitShim);
        overrideMethodIfPossible(doc, 'msExitFullscreen', exitShim);

        definePropertyIfPossible(doc, 'fullscreenEnabled', {
            configurable: true,
            get: () => true,
        });
        definePropertyIfPossible(doc, 'webkitFullscreenEnabled', {
            configurable: true,
            get: () => true,
        });
        definePropertyIfPossible(doc, 'mozFullScreenEnabled', {
            configurable: true,
            get: () => true,
        });
        definePropertyIfPossible(doc, 'msFullscreenEnabled', {
            configurable: true,
            get: () => true,
        });

        definePropertyIfPossible(doc, 'fullscreenElement', {
            configurable: true,
            get: () => androidFullscreenElement,
        });
        definePropertyIfPossible(doc, 'webkitFullscreenElement', {
            configurable: true,
            get: () => androidFullscreenElement,
        });
        definePropertyIfPossible(doc, 'mozFullScreenElement', {
            configurable: true,
            get: () => androidFullscreenElement,
        });
        definePropertyIfPossible(doc, 'msFullscreenElement', {
            configurable: true,
            get: () => androidFullscreenElement,
        });
    }

    async function requestImmersiveFullscreen() {
        const doc = /** @type {any} */ (getDocument());
        if (!canUseFullscreenApi(doc, getWindow()) || getCurrentFullscreenElement()) {
            return;
        }
        const root = /** @type {any} */ (doc.documentElement);
        const request =
            root.requestFullscreen
            || root.webkitRequestFullscreen
            || root.mozRequestFullScreen
            || root.msRequestFullscreen;
        if (typeof request !== 'function') {
            return;
        }
        try {
            await request.call(root);
        } catch (error) {
            console.debug('Immersive fullscreen request was rejected', error);
        }
    }

    async function exitImmersiveFullscreen() {
        if (!getCurrentFullscreenElement()) {
            return;
        }
        const doc = /** @type {any} */ (getDocument());
        const exit =
            doc.exitFullscreen
            || doc.webkitExitFullscreen
            || doc.mozCancelFullScreen
            || doc.msExitFullscreen;
        if (typeof exit !== 'function') {
            return;
        }
        try {
            await exit.call(doc);
        } catch (error) {
            console.debug('Immersive fullscreen exit was rejected', error);
        }
    }

    function updateImmersiveModeUi() {
        const $ = getJQuery();
        const toggle = $('#immersive_mode_toggle');
        const icon = $('#immersiveModeIcon');
        const label = $('#immersiveModeLabel');
        const translationKey = isImmersiveModeEnabled ? 'Exit immersive mode' : 'Enter immersive mode';
        const title = isImmersiveModeEnabled ? t`Exit immersive mode` : t`Enter immersive mode`;

        if (!icon.length && !toggle.length) {
            return;
        }

        icon
            .toggleClass('fa-expand', !isImmersiveModeEnabled)
            .toggleClass('fa-compress', isImmersiveModeEnabled)
            .attr('title', title);

        if (icon.hasClass('drawer-icon')) {
            icon
                .toggleClass('closedIcon', !isImmersiveModeEnabled)
                .toggleClass('openIcon', isImmersiveModeEnabled);
        }

        toggle
            .attr('data-i18n', `[title]${translationKey}`)
            .attr('title', title)
            .attr('aria-pressed', String(isImmersiveModeEnabled));

        if (label.length) {
            label.attr('data-i18n', translationKey);
            label.text(title);
        }
    }

    async function onImmersiveFullscreenChanged() {
        updateImmersiveModeUi();
        if (!immersiveModeUsesFullscreen) {
            return;
        }
        if (!getCurrentFullscreenElement() && isImmersiveModeEnabled) {
            await setImmersiveMode(false, { useFullscreen: false });
        }
    }

    async function setImmersiveMode(enabled, { useFullscreen = true, persist = true, source = 'user' } = {}) {
        const win = getWindow();
        const doc = getDocument();
        const powerUser = host.getPowerUser();
        const shouldEnable = Boolean(enabled);
        immersiveModeUsesFullscreen = shouldEnable ? Boolean(useFullscreen && canUseFullscreenApi(doc, win)) : false;
        isImmersiveModeEnabled = shouldEnable;
        setAndroidFullscreenState(shouldEnable, doc.documentElement);
        doc.body.classList.toggle('luker-immersive-mode', shouldEnable);
        doc.body.classList.toggle(
            'luker-immersive-keep-top-bar',
            shouldEnable && Boolean(powerUser.immersive_mode_keep_top_bar),
        );
        syncNativeImmersiveMode(shouldEnable, source);
        applyImmersiveLayoutOverrides(shouldEnable);
        host.syncNativeSystemBarsColor();
        updateImmersiveModeUi();

        if (persist && powerUser.immersive_mode_last_state !== shouldEnable) {
            powerUser.immersive_mode_last_state = shouldEnable;
            host.saveSettingsDebounced();
        }

        if (shouldEnable) {
            if (useFullscreen) {
                await requestImmersiveFullscreen();
            }
            return;
        }

        if (useFullscreen) {
            await exitImmersiveFullscreen();
        }
    }

    async function toggleImmersiveMode() {
        await setImmersiveMode(!isImmersiveModeEnabled);
    }

    function installWindowNativeHooks() {
        const win = getWindow();
        if (typeof win === 'undefined') {
            return;
        }
        installAndroidFullscreenApiShim();
        win.__lukerSetImmersiveModeFromNative = (enabled) => {
            void setImmersiveMode(Boolean(enabled), { useFullscreen: false, persist: false });
        };
        win.__lukerHandleBack = () => {
            try {
                const $ = win.jQuery;
                if (typeof $ !== 'function') {
                    return 'noop';
                }

                const doc = getDocument();
                // Anything the existing Escape handler would react to: dispatch Escape and let it run.
                // Mirrors the priority order in RossAscends-mods.js #handleEscape.
                const escapeIsActionable =
                    $('#curEditTextarea').is(':visible')
                    || $('#mes_stop').is(':visible')
                    || !!doc.querySelector('dialog[open]')
                    || $('#dialogue_popup, #select_chat_popup, #character_popup, #dialogue_del_mes_cancel').is(':visible')
                    || $('#logprobsViewer, #cfgConfig, #floatingPrompt, #WorldInfo').is(':visible')
                    || $('#movingDivs > div:visible').length > 0
                    || $('.drawer-content.openDrawer')
                        .not('#WorldInfo').not('#left-nav-panel').not('#right-nav-panel')
                        .not('#floatingPrompt').not('#cfgConfig').not('#logprobsViewer')
                        .not('#movingDivs > div')
                        .filter(':visible').length > 0;

                if (escapeIsActionable) {
                    const KeyboardEventCtor = getKeyboardEventCtor();
                    doc.dispatchEvent(new KeyboardEventCtor('keydown', {
                        key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
                        bubbles: true, cancelable: true,
                    }));
                    return 'consumed';
                }

                // Left/right nav drawers are the primary mobile entry points but Escape does not close them.
                if ($('#left-nav-panel').hasClass('openDrawer')) {
                    $('#leftNavDrawerIcon').trigger('click');
                    return 'consumed';
                }
                if ($('#right-nav-panel').hasClass('openDrawer')) {
                    $('#rightNavDrawerIcon').trigger('click');
                    return 'consumed';
                }

                // In a chat? Closing it returns to the welcome screen. closeCurrentChat()
                // prompts for confirmation when tasks or edits are active; consume the press
                // so the exit-confirm toast does not stack on top.
                if (host.getThisChid() !== undefined || host.getSelectedGroup()) {
                    void host.closeCurrentChat();
                    return 'consumed';
                }

                return 'unhandled';
            } catch (error) {
                console.warn('Failed to handle back press from native', error);
                return 'noop';
            }
        };
    }

    return {
        applyImmersiveLayoutOverrides,
        syncNativeImmersiveMode,
        dispatchFullscreenChangeEvent,
        setAndroidFullscreenState,
        installAndroidFullscreenApiShim,
        requestImmersiveFullscreen,
        exitImmersiveFullscreen,
        updateImmersiveModeUi,
        onImmersiveFullscreenChanged,
        setImmersiveMode,
        toggleImmersiveMode,
        getIsImmersiveModeEnabled: () => isImmersiveModeEnabled,
        installWindowNativeHooks,
    };
}
