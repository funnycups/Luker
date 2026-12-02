// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

/**
 * Whether closing the window hides it instead of quitting. Hiding only works
 * where something else can bring the window back: a tray icon or an
 * application menu the platform itself keeps around. Linux has neither, so a
 * hidden window there would have no way back.
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
export function hidesOnClose(platform) {
    return platform !== 'linux';
}

/**
 * Whether this platform carries a tray icon. Windows tucks the app into its
 * notification area; the other platforms do not.
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
export function usesTray(platform) {
    return platform === 'win32';
}

/**
 * Selects the Windows notification-area tray icon matching the active OS theme.
 * @param {boolean} shouldUseDarkColors
 * @returns {'tray-icon-dark.png' | 'tray-icon.png'}
 */
export function trayIconFilename(shouldUseDarkColors) {
    return shouldUseDarkColors ? 'tray-icon-dark.png' : 'tray-icon.png';
}

/**
 * Subscribes a live Electron Tray instance to `nativeTheme` updates so the
 * Windows notification-area icon switches immediately when the user toggles
 * light/dark mode. Returns an idempotent disposer that detaches the listener.
 * @param {{
 *   tray: { isDestroyed: () => boolean, setImage: (image: any) => void },
 *   nativeTheme: { shouldUseDarkColorsForSystemIntegratedUI: boolean, on: Function, off?: Function, removeListener?: Function },
 *   loadIcon: (filename: string) => any,
 * }} options
 * @returns {() => void}
 */
export function bindTrayThemeSync({ tray, nativeTheme, loadIcon }) {
    const onUpdated = () => {
        if (!tray || tray.isDestroyed()) {
            return;
        }
        tray.setImage(loadIcon(trayIconFilename(nativeTheme.shouldUseDarkColorsForSystemIntegratedUI)));
    };
    nativeTheme.on('updated', onUpdated);
    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (typeof nativeTheme.off === 'function') {
            nativeTheme.off('updated', onUpdated);
        } else if (typeof nativeTheme.removeListener === 'function') {
            nativeTheme.removeListener('updated', onUpdated);
        }
    };
}

/**
 * Which devtools action a key event triggers, or null when the key is not a
 * devtools shortcut. macOS always returns null: its application menu already
 * binds the toggle, so a second handler there would fire alongside the menu
 * accelerator and the two would cancel out.
 * @param {NodeJS.Platform} platform
 * @param {{type?: string, key?: string, control?: boolean, shift?: boolean, alt?: boolean, meta?: boolean}} input
 * @returns {'toggle' | null}
 */
export function devtoolsShortcutFor(platform, input) {
    if (platform === 'darwin') {
        return null;
    }
    if (input?.type && input.type !== 'keyDown') {
        return null;
    }

    const key = String(input?.key ?? '');
    if (key === 'F12' && !input?.alt && !input?.meta) {
        return 'toggle';
    }

    // Shift makes the reported key an uppercase 'I', so compare case-insensitively.
    if (input?.control && input?.shift && !input?.alt && !input?.meta && key.toLowerCase() === 'i') {
        return 'toggle';
    }

    return null;
}

/**
 * Which reload action a key event triggers on platforms without an application
 * menu, or null when the key is not a reload shortcut. macOS always returns
 * null because its View menu already binds the reload accelerators.
 * @param {NodeJS.Platform} platform
 * @param {{type?: string, key?: string, control?: boolean, shift?: boolean, alt?: boolean, meta?: boolean}} input
 * @returns {'reload' | 'force-reload' | null}
 */
export function reloadShortcutFor(platform, input) {
    if (platform === 'darwin') {
        return null;
    }
    if (input?.type && input.type !== 'keyDown') {
        return null;
    }
    if (input?.alt || input?.meta) {
        return null;
    }

    const key = String(input?.key ?? '');
    if (key === 'F5') {
        return (input?.control || input?.shift) ? 'force-reload' : 'reload';
    }

    if (input?.control && key.toLowerCase() === 'r') {
        return input?.shift ? 'force-reload' : 'reload';
    }

    return null;
}
