import { hljs } from '../../lib.js';

const marker = 'data-tavern-helper-highlight-skipped';
const highlightWithoutTavernHelper = hljs.highlightElement;
let extensionName = null;

export function setTavernHelperHighlightExtension(name) {
    extensionName = typeof name === 'string' && name ? name : null;
}

export function getTavernHelperHighlightExtension() {
    return extensionName;
}

export function skipTavernHelperCodeHighlight(code, extensionSettings) {
    const render = extensionSettings.tavern_helper?.render;
    if (!extensionName || extensionSettings.disabledExtensions.includes(extensionName)
        || render?.enabled !== true || render.optimize_hljs !== true) {
        return false;
    }

    // Match the frontend HTML detection used by JS-Slash-Runner.
    const content = code.textContent;
    if (!['html>', '<head>', '<body'].some(tag => content.includes(tag))) {
        return false;
    }
    code.setAttribute(marker, '');
    return true;
}

/** Restore highlighting for the current chat if the expected extension fails to load. */
export function restoreTavernHelperCodeHighlight(name) {
    if (!extensionName || extensionName !== name) {
        return;
    }
    extensionName = null;

    for (const code of document.querySelectorAll(`#chat pre code[${marker}]`)) {
        code.removeAttribute(marker);
        const copyButton = code.querySelector(':scope > .code-copy');
        copyButton?.remove();
        try {
            highlightWithoutTavernHelper.call(hljs, code);
        } finally {
            if (copyButton) code.append(copyButton);
        }
    }
}
