/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, expect, beforeAll, beforeEach, jest } from '@jest/globals';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const createCodeEditorMock = jest.fn();
const POPUP_TYPE = { TEXT: 1, CONFIRM: 2 };
const POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null };

let popupShowDriver = null;

class StubPopup {
    constructor(html, type, _val, opts = {}) {
        this.html = html;
        this.type = type;
        this.opts = opts;
        this.result = POPUP_RESULT.CANCELLED;
        this.dlg = document.createElement('dialog');
        this.dlg.innerHTML = html;
    }

    show() {
        document.body.append(this.dlg);
        return new Promise((resolve, reject) => {
            Promise.resolve().then(async () => {
                try {
                    const res = await popupShowDriver(this);
                    this.opts.onClose?.(this);
                    this.dlg.remove();
                    resolve(res);
                } catch (err) {
                    this.opts.onClose?.(this);
                    this.dlg.remove();
                    reject(err);
                }
            });
        });
    }
}

let openCustomToolEditor;

beforeAll(async () => {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    new Function('window', 'document', jqSource).call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
    globalThis.Luker = {
        getContext: () => ({
            Popup: StubPopup,
            POPUP_TYPE,
            POPUP_RESULT,
        }),
    };

    jest.unstable_mockModule('../../public/scripts/lib/code-editor.js', () => ({
        createCodeEditor: (...args) => createCodeEditorMock(...args),
    }));

    ({ openCustomToolEditor } = await import('../../public/scripts/extensions/orchestrator/custom-tool-editor.js'));
});

beforeEach(() => {
    document.body.innerHTML = '';
    createCodeEditorMock.mockReset();
    createCodeEditorMock.mockImplementation(async (_container, options = {}) => {
        let value = String(options.value ?? '');
        return {
            getValue: () => value,
            setValue: (next) => { value = String(next ?? ''); },
            destroy: jest.fn(),
        };
    });
});

describe('openCustomToolEditor eager mounting before Popup onOpen', () => {
    test('clicking Save before onOpen animation settles still mounts editors and saves valid tool', async () => {
        popupShowDriver = async (popup) => {
            // Simulate user filling name + description and clicking Save BEFORE
            // Popup's opening animation ends (onOpen has NOT been called yet).
            popup.dlg.querySelector('[data-orch-ct-name]').value = 'check_harbor';
            popup.dlg.querySelector('[data-orch-ct-description]').value = 'Check harbor beacon';
            popup.result = POPUP_RESULT.AFFIRMATIVE;
            const ok = await popup.opts.onClosing(popup);
            expect(ok).toBe(true);
            return POPUP_RESULT.AFFIRMATIVE;
        };

        const result = await openCustomToolEditor({
            initial: null,
            nameInUse: () => false,
            nameConflictsBuiltin: () => false,
            t: s => s,
        });

        expect(createCodeEditorMock).toHaveBeenCalledTimes(3);
        expect(result).toEqual({
            name: 'check_harbor',
            displayName: '',
            description: 'Check harbor beacon',
            mode: 'write',
            parameters: { type: 'object' },
            body: '',
            simulateBody: '',
        });
    });
});
