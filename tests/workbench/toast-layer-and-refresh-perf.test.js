/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach } from '@jest/globals';
import { createWindow } from '../../public/scripts/extensions/workbench/ui/window.js';

const SHELL_CSS = readFileSync(
    fileURLToPath(new URL('../../public/scripts/extensions/workbench/css/shell.css', import.meta.url)),
    'utf8',
);

beforeAll(() => {
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
    }
    if (!globalThis.cancelAnimationFrame) {
        globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    }
});

beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
    localStorage.clear();
});

describe('workbench window toast layering via body.wb-win-open', () => {
    test('toggles body.wb-win-open across expand, immediate collapse, animated collapse, multi-window, and destroy', async () => {
        const styleEl = document.createElement('style');
        styleEl.textContent = SHELL_CSS;
        document.head.appendChild(styleEl);

        const toast = document.createElement('div');
        toast.id = 'toast-container';
        document.body.appendChild(toast);

        const winA = createWindow({
            title: 'Workbench A',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: true,
            pillVisible: () => false,
        });
        const winB = createWindow({
            title: 'Workbench B',
            theme: () => 'dark',
            onThemeToggle: () => {},
            startCollapsed: true,
            pillVisible: () => false,
        });
        document.body.append(winA.layer, winB.layer);

        try {
            // Collapsed windows keep body clean
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Expanding raises #toast-container above the workbench window
            winA.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            expect(getComputedStyle(toast).zIndex).toBe('2147483000');

            // Immediate collapse clears body.wb-win-open
            winA.collapse();
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');

            // Animated collapse keeps body.wb-win-open while exit transition runs and clears when hidden
            let resolveAnim;
            winA.win.animate = () => ({
                cancel: () => {},
                finished: new Promise((resolve) => { resolveAnim = resolve; }),
            });
            winA.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winA.collapse();
            expect(winA.win.hidden).toBe(false);
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            resolveAnim();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(winA.win.hidden).toBe(true);
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            delete winA.win.animate;

            // Multiple open windows retain body.wb-win-open until the last window closes or is destroyed
            winA.expand();
            winB.expand();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winA.collapse();
            expect(document.body.classList.contains('wb-win-open')).toBe(true);
            winB.destroy();
            expect(document.body.classList.contains('wb-win-open')).toBe(false);
            expect(getComputedStyle(toast).zIndex).not.toBe('2147483000');
        } finally {
            winA.destroy();
            winB.destroy();
            styleEl.remove();
            document.body.classList.remove('wb-win-open');
        }
    });
});
