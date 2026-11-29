import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '@jest/globals';
import {
    hidesOnClose,
    usesTray,
    trayIconFilename,
    bindTrayThemeSync,
    devtoolsShortcutFor,
    reloadShortcutFor,
} from '../desktop-app/window-behaviour.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('desktop window behaviour per platform', () => {
    test('hides on close everywhere the app has a way back', () => {
        expect(hidesOnClose('darwin')).toBe(true);
        expect(hidesOnClose('win32')).toBe(true);
    });

    test('quits on close where nothing could bring the window back', () => {
        expect(hidesOnClose('linux')).toBe(false);
    });

    test('only windows gets a tray', () => {
        expect(usesTray('win32')).toBe(true);
        expect(usesTray('linux')).toBe(false);
        expect(usesTray('darwin')).toBe(false);
    });

    test('trayIconFilename selects light and dark tray icons by system theme', () => {
        expect(trayIconFilename(true)).toBe('tray-icon-dark.png');
        expect(trayIconFilename(false)).toBe('tray-icon.png');
    });

    test('bindTrayThemeSync follows Windows system shell theme and detaches listener on dispose', () => {
        // Simulate Windows Custom mode where app theme (`shouldUseDarkColors`) disagrees
        // with system taskbar theme (`shouldUseDarkColorsForSystemIntegratedUI`).
        const fakeTheme = Object.assign(new EventEmitter(), {
            shouldUseDarkColors: false,
            shouldUseDarkColorsForSystemIntegratedUI: true,
        });
        const applied = [];
        let destroyed = false;
        const fakeTray = {
            isDestroyed: () => destroyed,
            setImage: (img) => applied.push(img),
        };

        const dispose = bindTrayThemeSync({
            tray: fakeTray,
            nativeTheme: fakeTheme,
            loadIcon: (filename) => `icon:${filename}`,
        });

        // Dark taskbar + Light apps -> dark-taskbar tray icon
        fakeTheme.emit('updated');
        // Light taskbar + Dark apps -> light-taskbar tray icon
        fakeTheme.shouldUseDarkColors = true;
        fakeTheme.shouldUseDarkColorsForSystemIntegratedUI = false;
        fakeTheme.emit('updated');
        expect(applied).toEqual(['icon:tray-icon-dark.png', 'icon:tray-icon.png']);
        expect(fakeTheme.listenerCount('updated')).toBe(1);

        // Even before dispose, a destroyed tray is skipped cleanly.
        destroyed = true;
        fakeTheme.shouldUseDarkColorsForSystemIntegratedUI = true;
        fakeTheme.emit('updated');
        expect(applied).toEqual(['icon:tray-icon-dark.png', 'icon:tray-icon.png']);

        dispose();
        expect(fakeTheme.listenerCount('updated')).toBe(0);

        const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop-app', 'main.js'), 'utf8');
        expect(mainSrc).toContain('bindTrayThemeSync(');
        expect(mainSrc).toContain('nativeTheme.shouldUseDarkColorsForSystemIntegratedUI');
    });

    test('windows and linux toggle devtools on F12 or Ctrl+Shift+I', () => {
        expect(devtoolsShortcutFor('win32', { key: 'F12' })).toBe('toggle');
        expect(devtoolsShortcutFor('linux', { key: 'F12' })).toBe('toggle');
        expect(devtoolsShortcutFor('win32', { key: 'i', control: true, shift: true })).toBe('toggle');
        expect(devtoolsShortcutFor('linux', { key: 'i', control: true, shift: true })).toBe('toggle');
    });

    test('darwin leaves the shortcut to the application menu', () => {
        expect(devtoolsShortcutFor('darwin', { key: 'F12' })).toBe(null);
        expect(devtoolsShortcutFor('darwin', { key: 'i', control: true, shift: true })).toBe(null);
    });

    test('unrelated keys do not toggle', () => {
        expect(devtoolsShortcutFor('win32', { key: 'i' })).toBe(null);
        expect(devtoolsShortcutFor('win32', { key: 'i', control: true })).toBe(null);
        expect(devtoolsShortcutFor('win32', { key: 'j', control: true, shift: true })).toBe(null);
        expect(devtoolsShortcutFor('win32', { type: 'keyUp', key: 'F12' })).toBe(null);
    });

    test('windows and linux reload on F5 or Ctrl+R and force-reload with Shift or Ctrl+F5', () => {
        for (const platform of ['win32', 'linux']) {
            expect(reloadShortcutFor(platform, { type: 'keyDown', key: 'F5' })).toBe('reload');
            expect(reloadShortcutFor(platform, { key: 'r', control: true })).toBe('reload');
            expect(reloadShortcutFor(platform, { key: 'R', control: true, shift: true })).toBe('force-reload');
            expect(reloadShortcutFor(platform, { key: 'F5', control: true })).toBe('force-reload');
            expect(reloadShortcutFor(platform, { key: 'F5', shift: true })).toBe('force-reload');
        }
    });

    test('reload shortcuts ignore keyUp, darwin, and unrelated modifiers', () => {
        expect(reloadShortcutFor('darwin', { key: 'F5' })).toBe(null);
        expect(reloadShortcutFor('darwin', { key: 'r', control: true })).toBe(null);
        expect(reloadShortcutFor('win32', { type: 'keyUp', key: 'F5' })).toBe(null);
        expect(reloadShortcutFor('win32', { type: 'keyUp', key: 'r', control: true })).toBe(null);
        expect(reloadShortcutFor('win32', { key: 'r' })).toBe(null);
        expect(reloadShortcutFor('win32', { key: 'r', control: true, alt: true })).toBe(null);
        expect(reloadShortcutFor('win32', { key: 'F5', alt: true })).toBe(null);
    });
});
