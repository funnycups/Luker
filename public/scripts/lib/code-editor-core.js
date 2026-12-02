// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure, DOM-optional helpers for Luker's shared CodeMirror 6 platform component.
 * Kept import-free so Node Jest tests can exercise every rule directly.
 */

const LIGHT_THEME_NAMES = new Set(['light', 'mist', 'latte']);
const DARK_THEME_NAMES = new Set(['dark', 'ocean', 'dusk']);

const LANGUAGE_ALIASES = new Map([
    ['yaml', 'yaml'],
    ['yml', 'yaml'],
    ['json', 'json'],
    ['jsonc', 'json'],
    ['javascript', 'javascript'],
    ['js', 'javascript'],
    ['mjs', 'javascript'],
    ['cjs', 'javascript'],
    ['jsx', 'jsx'],
    ['typescript', 'typescript'],
    ['ts', 'typescript'],
    ['tsx', 'tsx'],
    ['css', 'css'],
    ['html', 'html'],
    ['htm', 'html'],
    ['svg', 'html'],
    ['markdown', 'markdown'],
    ['md', 'markdown'],
    ['markdown-frontmatter', 'markdown-frontmatter'],
    ['plain', 'plain'],
    ['text', 'plain'],
]);

/**
 * Complete list of `@codemirror/search` phrases localized via `EditorState.phrases`.
 * @type {ReadonlyArray<{ cmKey: string, defaultText: string, i18nKey: string }>}
 */
export const CODE_EDITOR_PHRASE_SPEC = Object.freeze([
    Object.freeze({ cmKey: 'Find', defaultText: 'Find', i18nKey: 'codeEditor_find' }),
    Object.freeze({ cmKey: 'Replace', defaultText: 'Replace', i18nKey: 'codeEditor_replace' }),
    Object.freeze({ cmKey: 'next', defaultText: 'next', i18nKey: 'codeEditor_next' }),
    Object.freeze({ cmKey: 'previous', defaultText: 'previous', i18nKey: 'codeEditor_previous' }),
    Object.freeze({ cmKey: 'all', defaultText: 'all', i18nKey: 'codeEditor_all' }),
    Object.freeze({ cmKey: 'match case', defaultText: 'match case', i18nKey: 'codeEditor_matchCase' }),
    Object.freeze({ cmKey: 'regexp', defaultText: 'regexp', i18nKey: 'codeEditor_regexp' }),
    Object.freeze({ cmKey: 'by word', defaultText: 'by word', i18nKey: 'codeEditor_byWord' }),
    Object.freeze({ cmKey: 'replace', defaultText: 'replace', i18nKey: 'codeEditor_replaceNext' }),
    Object.freeze({ cmKey: 'replace all', defaultText: 'replace all', i18nKey: 'codeEditor_replaceAll' }),
    Object.freeze({ cmKey: 'close', defaultText: 'close', i18nKey: 'codeEditor_close' }),
    Object.freeze({ cmKey: 'Go to line', defaultText: 'Go to line', i18nKey: 'codeEditor_goToLine' }),
    Object.freeze({ cmKey: 'go', defaultText: 'go', i18nKey: 'codeEditor_go' }),
    Object.freeze({ cmKey: 'current match', defaultText: 'current match', i18nKey: 'codeEditor_currentMatch' }),
    Object.freeze({ cmKey: 'on line', defaultText: 'on line', i18nKey: 'codeEditor_onLine' }),
    Object.freeze({ cmKey: 'replaced match on line $', defaultText: 'replaced match on line $', i18nKey: 'codeEditor_replacedMatchOnLine' }),
    Object.freeze({ cmKey: 'replaced $ matches', defaultText: 'replaced $ matches', i18nKey: 'codeEditor_replacedMatches' }),
]);

/**
 * Resolves a canonical language ID from an explicit language name or file path.
 * @param {string | { language?: string, filePath?: string } | null | undefined} spec
 * @returns {'yaml'|'json'|'javascript'|'typescript'|'jsx'|'tsx'|'css'|'html'|'markdown'|'markdown-frontmatter'|'plain'}
 */
export function resolveLanguageId(spec) {
    if (typeof spec === 'string') {
        const direct = LANGUAGE_ALIASES.get(spec.trim().toLowerCase());
        if (direct) return /** @type {any} */ (direct);
        return resolveLanguageId({ filePath: spec });
    }
    if (!spec || typeof spec !== 'object') {
        return 'plain';
    }
    if (typeof spec.language === 'string' && spec.language.trim()) {
        const mapped = LANGUAGE_ALIASES.get(spec.language.trim().toLowerCase());
        if (mapped) return /** @type {any} */ (mapped);
    }
    const rawPath = typeof spec.filePath === 'string' ? spec.filePath.trim() : '';
    if (!rawPath) return 'plain';
    const baseName = rawPath.split(/[\\/]/).pop() || '';
    if (baseName === 'SKILL.md') {
        return 'markdown-frontmatter';
    }
    const dotIdx = baseName.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === baseName.length - 1) {
        return 'plain';
    }
    const ext = baseName.slice(dotIdx + 1).toLowerCase();
    return /** @type {any} */ (LANGUAGE_ALIASES.get(ext) || 'plain');
}

/**
 * Resolves `'light'` or `'dark'` for a CodeMirror instance from explicit theme,
 * host element `data-theme`, or document root `data-theme-luminance`.
 * @param {object} [opts]
 * @param {'auto'|'light'|'dark'|string} [opts.theme='auto']
 * @param {{ dataset?: Record<string, string | undefined> } | null} [opts.themeElement]
 * @param {{ dataset?: Record<string, string | undefined> } | null} [opts.rootElement]
 * @returns {'light' | 'dark'}
 */
export function resolveThemeMode({ theme = 'auto', themeElement = null, rootElement = null } = {}) {
    if (theme === 'light' || theme === 'dark') {
        return theme;
    }
    const hostTheme = String(themeElement?.dataset?.theme || '').trim().toLowerCase();
    if (LIGHT_THEME_NAMES.has(hostTheme)) return 'light';
    if (DARK_THEME_NAMES.has(hostTheme)) return 'dark';

    const rootLum = String(rootElement?.dataset?.themeLuminance || '').trim().toLowerCase();
    if (rootLum === 'light') return 'light';
    return 'dark';
}

/**
 * Slices a string to at most `maxCodeUnits` UTF-16 code units without leaving a
 * trailing lone high surrogate.
 * @param {string} text
 * @param {number} maxCodeUnits
 * @returns {string}
 */
function sliceSurrogateSafe(text, maxCodeUnits) {
    if (maxCodeUnits <= 0) return '';
    if (text.length <= maxCodeUnits) return text;
    let end = maxCodeUnits;
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
        end -= 1;
    }
    return text.slice(0, end);
}

/**
 * Computes a clamped replacement string when an edit would exceed `maxLength`
 * UTF-16 code units (matching HTML `<textarea maxlength>` semantics).
 * Returns `null` when the edit already fits within `maxLength`.
 * @param {{ currentLength: number, from: number, to: number, insertText: string, maxLength: number }} params
 * @returns {string | null}
 */
export function clampInsertTextForMaxLength({ currentLength, from, to, insertText, maxLength }) {
    if (!Number.isFinite(maxLength) || maxLength < 0) {
        return null;
    }
    const deleted = Math.max(0, to - from);
    const remaining = currentLength - deleted;
    if (remaining + insertText.length <= maxLength) {
        return null;
    }
    const allowance = Math.max(0, maxLength - remaining);
    return sliceSurrogateSafe(insertText, allowance);
}

/**
 * Returns true when an `Escape` keydown event originating at `target` belongs
 * to a CodeMirror editor that currently has an open panel (e.g. search bar) or
 * tooltip (e.g. autocomplete), so enclosing capturing modal handlers yield to
 * CodeMirror first.
 * @param {any} target
 * @returns {boolean}
 */
export function shouldBlockEscapeClose(target) {
    if (!target || typeof target.closest !== 'function') {
        return false;
    }
    const editor = target.closest('.cm-editor');
    if (!editor || typeof editor.querySelector !== 'function') {
        return false;
    }
    return Boolean(editor.querySelector('.cm-panels, .cm-tooltip'));
}

/**
 * Returns true when an asynchronous CodeMirror mount should abort before
 * attaching an EditorView to `container`.
 * @param {{ signal?: { aborted?: boolean } | null, container?: { isConnected?: boolean } | null, allowDetachedMount?: boolean }} [opts]
 * @returns {boolean}
 */
export function shouldAbortCodeEditorMount({ signal = null, container = null, allowDetachedMount = false } = {}) {
    if (signal?.aborted) {
        return true;
    }
    if (!allowDetachedMount && container && container.isConnected === false) {
        return true;
    }
    return false;
}
