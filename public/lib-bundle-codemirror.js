/**
 * CodeMirror 6 bundle shared across Luker's code/config editors.
 * Lazy-loaded on demand via /codemirror.bundle.js.
 */
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightSpecialChars, drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightActiveLine, placeholder } from '@codemirror/view';
import { EditorState, Compartment, Annotation } from '@codemirror/state';
import { defaultHighlightStyle, syntaxHighlighting, indentOnInput, bracketMatching, foldGutter, foldKeymap, LanguageDescription, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { yaml, yamlFrontmatter } from '@codemirror/lang-yaml';
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { searchKeymap, highlightSelectionMatches, openSearchPanel, closeSearchPanel, searchPanelOpen } from '@codemirror/search';
import { lintKeymap } from '@codemirror/lint';
import { oneDark } from '@codemirror/theme-one-dark';

export {
    // View
    EditorView,
    keymap,
    lineNumbers,
    highlightActiveLineGutter,
    highlightSpecialChars,
    drawSelection,
    dropCursor,
    rectangularSelection,
    crosshairCursor,
    highlightActiveLine,
    placeholder,
    // State
    EditorState,
    Compartment,
    Annotation,
    // Language
    defaultHighlightStyle,
    syntaxHighlighting,
    indentOnInput,
    bracketMatching,
    foldGutter,
    foldKeymap,
    LanguageDescription,
    HighlightStyle,
    tags,
    // Languages
    javascript,
    css,
    html,
    json,
    markdown,
    yaml,
    yamlFrontmatter,
    // Autocomplete
    autocompletion,
    completionKeymap,
    closeBrackets,
    closeBracketsKeymap,
    // Commands
    defaultKeymap,
    history,
    historyKeymap,
    indentWithTab,
    // Search
    searchKeymap,
    highlightSelectionMatches,
    openSearchPanel,
    closeSearchPanel,
    searchPanelOpen,
    // Lint
    lintKeymap,
    // Theme
    oneDark,
};
