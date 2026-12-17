import { expect } from '@playwright/test';

/**
 * Waits until a CodeMirror 6 instance inside `root` has mounted and is visible.
 * @param {import('@playwright/test').Locator} root
 * @param {{ timeout?: number }} [opts]
 */
export async function waitForCodeEditor(root, { timeout = 15_000 } = {}) {
    const content = root.locator('.cm-editor .cm-content').first();
    await expect(content).toBeVisible({ timeout });
    return content;
}

/**
 * Read-only inspection of the full CodeMirror 6 document text (handles virtualized
 * long documents that extend outside the viewport).
 * @param {import('@playwright/test').Locator} root
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function readCodeEditorText(root, { timeout = 15_000 } = {}) {
    const content = await waitForCodeEditor(root, { timeout });
    return await content.evaluate((el) => {
        const view = el.cmTile?.root?.view;
        if (view?.state?.doc) {
            return view.state.doc.toString();
        }
        return el.innerText;
    });
}

/**
 * Replaces the full document inside a CodeMirror 6 editor using real user focus,
 * select-all, backspace, and keyboard text insertion.
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator} root
 * @param {string} text
 * @param {{ timeout?: number }} [opts]
 */
export async function replaceCodeEditorText(page, root, text, { timeout = 15_000 } = {}) {
    const content = await waitForCodeEditor(root, { timeout });
    // Click the visible `.cm-scroller` viewport rather than `.cm-content`: a long
    // document scrolled to the bottom gives `.cm-content` a negative-top 40kpx box,
    // causing Playwright hit-testing inside nested scroll containers to miss.
    await root.locator('.cm-editor .cm-scroller').first().click();
    await expect(content).toBeFocused({ timeout });
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    const next = String(text ?? '');
    if (next.length > 0) {
        await page.keyboard.insertText(next);
    }
}

/**
 * Checks whether a CodeMirror 6 host is currently read-only.
 * @param {import('@playwright/test').Locator} root
 * @returns {Promise<boolean>}
 */
export async function isCodeEditorReadOnly(root) {
    const attr = await root.getAttribute('data-readonly');
    if (attr === 'true') return true;
    const content = root.locator('.cm-editor .cm-content').first();
    if (await content.count()) {
        return (await content.getAttribute('contenteditable')) === 'false';
    }
    return false;
}

/**
 * Asserts the read-only / editable state of a CodeMirror 6 editor.
 * @param {import('@playwright/test').Locator} root
 * @param {boolean} expectedReadOnly
 * @param {{ timeout?: number }} [opts]
 */
export async function expectCodeEditorReadOnly(root, expectedReadOnly, { timeout = 10_000 } = {}) {
    await expect(root).toHaveAttribute('data-readonly', String(expectedReadOnly), { timeout });
    const content = await waitForCodeEditor(root, { timeout });
    await expect(content).toHaveAttribute('contenteditable', expectedReadOnly ? 'false' : 'true', { timeout });
}
