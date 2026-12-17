import { isMobile } from './RossAscends-mods.js';
import { getCurrentLocale } from './i18n.js';
import {
    createUserSettingsUiController,
    openEnclosingInlineDrawers,
} from './lib/user-settings-ui-core.js';

let controller = null;
let pendingOnCustomCssVisible = null;
let pendingCategorySelectInterceptor = null;

/**
 * Initializes the User Settings drawer navigation and environment-pruning controller.
 * @returns {ReturnType<typeof createUserSettingsUiController> | null} Active controller or null if the drawer is absent.
 */
export function initUserSettingsUi() {
    const root = typeof document !== 'undefined' ? document.getElementById('user-settings-block') : null;
    if (!root) {
        return null;
    }

    if (controller) {
        controller.destroy();
    }

    controller = createUserSettingsUiController({
        root,
        win: typeof window !== 'undefined' ? window : globalThis,
        isMobileFn: isMobile,
        getLocaleFn: getCurrentLocale,
        onCustomCssVisible: pendingOnCustomCssVisible,
    });

    if (pendingCategorySelectInterceptor) {
        controller.setCategorySelectInterceptor(pendingCategorySelectInterceptor);
    }

    controller.init();
    return controller;
}

/**
 * Returns the active User Settings UI controller instance, if initialized.
 * @returns {ReturnType<typeof createUserSettingsUiController> | null} Controller instance or null.
 */
export function getUserSettingsUiController() {
    return controller;
}

/**
 * Activates a User Settings category tab by ID.
 * @param {string} categoryId Target category ID.
 * @returns {boolean} True when activation succeeded.
 */
export function activateUserSettingsCategory(categoryId) {
    return controller ? controller.activateCategory(categoryId) : false;
}

/**
 * Reveals a setting control inside User Settings by expanding enclosing
 * disclosures/drawers and optionally switching categories and scrolling.
 * Falls back cleanly to direct DOM expansion if invoked prior to `initUserSettingsUi()`.
 * @param {Element | string} targetOrId Target element or element ID.
 * @param {{ switchTab?: boolean, scroll?: boolean }} [opts] Reveal options.
 * @returns {boolean} True when the target was found and revealed.
 */
export function revealUserSettingsControl(targetOrId, opts = {}) {
    if (controller) {
        return controller.revealControl(targetOrId, opts);
    }

    const doc = typeof document !== 'undefined' ? document : null;
    const root = doc?.getElementById?.('user-settings-block') ?? null;
    if (!root) {
        return false;
    }

    const target = typeof targetOrId === 'string'
        ? doc.getElementById(targetOrId)
        : targetOrId;
    if (!target || (target !== root && !root.contains(target))) {
        return false;
    }

    let details = target.closest?.('details') ?? null;
    while (details && root.contains(details)) {
        details.open = true;
        details = details.parentElement?.closest?.('details') ?? null;
    }

    openEnclosingInlineDrawers(target, root);
    return true;
}

/**
 * Re-evaluates environment pruning, empty-card hiding, and disclosure count badges.
 */
export function refreshUserSettingsVisibility() {
    controller?.refreshVisibility();
}

/**
 * Registers the callback invoked when the Custom CSS editor section becomes visible.
 * Safe to call before or after `initUserSettingsUi()`.
 * @param {() => void} cb Visibility callback.
 */
export function registerCustomCssVisibleCallback(cb) {
    pendingOnCustomCssVisible = typeof cb === 'function' ? cb : null;
    if (!controller) {
        return;
    }

    controller.setOnCustomCssVisible(pendingOnCustomCssVisible);
    controller.syncCustomCssVisibility();
}

/**
 * Registers an interceptor invoked before a user category tab click/keydown navigates.
 * @param {((categoryId: string) => void) | null} cb Interceptor callback.
 */
export function setCategorySelectInterceptor(cb) {
    pendingCategorySelectInterceptor = typeof cb === 'function' ? cb : null;
    controller?.setCategorySelectInterceptor(pendingCategorySelectInterceptor);
}
