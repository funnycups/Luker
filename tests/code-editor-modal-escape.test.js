/**
 * @jest-environment jsdom
 */

import { openModal } from '../public/scripts/extensions/memory-graph/lens/panels/modal.js';

describe('Memory Graph openModal Escape handling and onClose hook', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        globalThis.requestAnimationFrame = (cb) => {
            cb();
            return 0;
        };
    });

    function createApp() {
        const root = document.createElement('div');
        document.body.appendChild(root);
        let registeredClose = null;
        return {
            root,
            registerModal(closeFn) {
                registeredClose = closeFn;
                return () => {
                    registeredClose = null;
                };
            },
            triggerRegisteredClose() {
                registeredClose?.();
            },
        };
    }

    test('ignores defaultPrevented Escape so CodeMirror closes search panel first', () => {
        const app = createApp();
        let closeCount = 0;
        const content = document.createElement('div');
        openModal(app, {
            title: 'Edit graph JSON',
            content,
            okLabel: 'Apply Graph',
            onClose: () => {
                closeCount += 1;
            },
        });

        const backdrop = app.root.querySelector('.ml-dialog-backdrop');
        expect(backdrop).not.toBeNull();

        const preventedEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        preventedEsc.preventDefault();
        content.dispatchEvent(preventedEsc);

        expect(backdrop.isConnected).toBe(true);
        expect(closeCount).toBe(0);
    });

    test('closes on unprevented Escape and fires onClose once', () => {
        const app = createApp();
        let closeCount = 0;
        const content = document.createElement('div');
        openModal(app, {
            title: 'Edit graph JSON',
            content,
            okLabel: 'Apply Graph',
            onClose: () => {
                closeCount += 1;
            },
        });

        const backdrop = app.root.querySelector('.ml-dialog-backdrop');
        const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        content.dispatchEvent(esc);

        expect(backdrop.isConnected).toBe(false);
        expect(closeCount).toBe(1);
    });

    test('invokes onClose at most once even if closed repeatedly or via app.registerModal', () => {
        const app = createApp();
        let closeCount = 0;
        const close = openModal(app, {
            title: 'Edit graph JSON',
            content: document.createElement('div'),
            okLabel: 'Apply Graph',
            onClose: () => {
                closeCount += 1;
            },
        });

        app.triggerRegisteredClose();
        close();
        close();

        expect(closeCount).toBe(1);
    });
});
