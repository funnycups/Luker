// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared platform CodeMirror 6 wrapper for Luker's code/config editors.
 *
 * Lives under `public/scripts/lib/` (`LUKER_PLATFORM_DIRS`) so both core views
 * and Luker plugins import it directly while `/codemirror.bundle.js` remains
 * lazily loaded on first editor mount.
 */

import { translate } from '../i18n.js';
import {
    clampInsertTextForMaxLength,
    resolveLanguageId,
    resolveThemeMode,
    shouldAbortCodeEditorMount,
} from './code-editor-core.js';

export {
    resolveLanguageId,
    resolveThemeMode,
    shouldBlockEscapeClose,
} from './code-editor-core.js';

/** @type {Promise<any> | null} */
let cmBundlePromise = null;
let cmLoadAttempt = 0;

/**
 * Lazily loads `/codemirror.bundle.js` once per page session.
 * Rejections clear the cached promise and advance a retry query parameter so
 * browsers do not replay a failed ES module-map entry on subsequent retries.
 * @returns {Promise<any>}
 */
export function loadCodeMirror() {
    if (!cmBundlePromise) {
        const specifier = cmLoadAttempt === 0
            ? '/codemirror.bundle.js'
            : `/codemirror.bundle.js?retry=${cmLoadAttempt}`;
        cmBundlePromise = import(specifier).catch((err) => {
            cmBundlePromise = null;
            cmLoadAttempt += 1;
            throw err;
        });
    }
    return cmBundlePromise;
}

/**
 * Builds localized phrases for `@codemirror/search` via static literal keys so
 * `scripts/check-i18n-coverage.js` verifies every entry in zh-cn / zh-tw.
 * @returns {Record<string, string>}
 */
function buildSearchPhrases() {
    return {
        'Find': translate('Find', 'codeEditor_find'),
        'Replace': translate('Replace', 'codeEditor_replace'),
        'next': translate('next', 'codeEditor_next'),
        'previous': translate('previous', 'codeEditor_previous'),
        'all': translate('all', 'codeEditor_all'),
        'match case': translate('match case', 'codeEditor_matchCase'),
        'regexp': translate('regexp', 'codeEditor_regexp'),
        'by word': translate('by word', 'codeEditor_byWord'),
        'replace': translate('replace', 'codeEditor_replaceNext'),
        'replace all': translate('replace all', 'codeEditor_replaceAll'),
        'close': translate('close', 'codeEditor_close'),
        'Go to line': translate('Go to line', 'codeEditor_goToLine'),
        'go': translate('go', 'codeEditor_go'),
        'current match': translate('current match', 'codeEditor_currentMatch'),
        'on line': translate('on line', 'codeEditor_onLine'),
        'replaced match on line $': translate('replaced match on line $', 'codeEditor_replacedMatchOnLine'),
        'replaced $ matches': translate('replaced $ matches', 'codeEditor_replacedMatches'),
    };
}

/**
 * Builds Markdown fenced-code nested language descriptions from bundled modes.
 * @param {any} cm
 * @returns {any[]}
 */
function buildMarkdownCodeLanguages(cm) {
    return [
        cm.LanguageDescription.of({ name: 'JavaScript', alias: ['js', 'mjs', 'cjs'], support: cm.javascript() }),
        cm.LanguageDescription.of({ name: 'JSX', alias: ['jsx'], support: cm.javascript({ jsx: true }) }),
        cm.LanguageDescription.of({ name: 'TypeScript', alias: ['ts'], support: cm.javascript({ typescript: true }) }),
        cm.LanguageDescription.of({ name: 'TSX', alias: ['tsx'], support: cm.javascript({ jsx: true, typescript: true }) }),
        cm.LanguageDescription.of({ name: 'JSON', alias: ['json', 'jsonc'], support: cm.json() }),
        cm.LanguageDescription.of({ name: 'CSS', alias: ['css'], support: cm.css() }),
        cm.LanguageDescription.of({ name: 'HTML', alias: ['html', 'htm', 'svg'], support: cm.html() }),
        cm.LanguageDescription.of({ name: 'YAML', alias: ['yaml', 'yml'], support: cm.yaml() }),
        cm.LanguageDescription.of({ name: 'Markdown', alias: ['md', 'markdown'], support: cm.markdown() }),
    ];
}

/**
 * Resolves a CM6 language extension for a canonical language ID.
 * @param {any} cm
 * @param {string} langId
 * @returns {any}
 */
function buildLanguageExtension(cm, langId) {
    switch (langId) {
        case 'yaml':
            return cm.yaml();
        case 'json':
            return cm.json();
        case 'javascript':
            return cm.javascript();
        case 'jsx':
            return cm.javascript({ jsx: true });
        case 'typescript':
            return cm.javascript({ typescript: true });
        case 'tsx':
            return cm.javascript({ jsx: true, typescript: true });
        case 'css':
            return cm.css();
        case 'html':
            return cm.html();
        case 'markdown':
            return cm.markdown({ codeLanguages: buildMarkdownCodeLanguages(cm) });
        case 'markdown-frontmatter':
            return cm.yamlFrontmatter({ content: cm.markdown({ codeLanguages: buildMarkdownCodeLanguages(cm) }) });
        default:
            return [];
    }
}

/**
 * High-contrast syntax highlight palette for light surfaces (LukerWindow mist/latte,
 * light UI themes, light Lens surfaces).
 * @param {any} cm
 * @returns {any}
 */
function buildLightHighlightStyle(cm) {
    const t = cm.tags;
    return cm.HighlightStyle.define([
        { tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword], color: '#7c2d96', fontWeight: '500' },
        { tag: [t.name, t.deleted, t.character, t.macroName], color: '#1f2937' },
        { tag: [t.propertyName, t.attributeName], color: '#0369a1' },
        { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: '#1d4ed8' },
        { tag: [t.color, t.constant(t.name), t.standard(t.name), t.bool, t.null, t.atom], color: '#b45309' },
        { tag: [t.definition(t.name), t.separator], color: '#111827' },
        { tag: [t.typeName, t.className, t.number, t.changed, t.annotation, t.self, t.namespace], color: '#0f766e' },
        { tag: [t.operator, t.url, t.escape, t.regexp, t.link, t.special(t.string)], color: '#0e7490' },
        { tag: [t.meta, t.comment], color: '#6b7280', fontStyle: 'italic' },
        { tag: t.strong, fontWeight: '700' },
        { tag: t.emphasis, fontStyle: 'italic' },
        { tag: t.strikethrough, textDecoration: 'line-through' },
        { tag: t.link, color: '#1d4ed8', textDecoration: 'underline' },
        { tag: t.heading, fontWeight: '700', color: '#1e3a8a' },
        { tag: [t.string, t.inserted, t.attributeValue], color: '#15803d' },
        { tag: [t.tagName, t.angleBracket], color: '#be123c' },
        { tag: t.invalid, color: '#dc2626' },
    ]);
}

/**
 * Builds the light or dark theme extension bundle.
 * @param {any} cm
 * @param {'light'|'dark'} mode
 * @returns {any[]}
 */
function buildThemeExtensions(cm, mode) {
    const baseChrome = cm.EditorView.theme({
        '&': {
            height: '100%',
            fontSize: '13px',
        },
        '.cm-scroller': {
            fontFamily: 'var(--monoFontFamily, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
            lineHeight: '1.55',
            overflow: 'auto',
        },
        '.cm-content': {
            padding: '8px 0',
        },
        '.cm-gutters': {
            userSelect: 'none',
        },
    }, { dark: mode === 'dark' });

    if (mode === 'light') {
        const lightSurface = cm.EditorView.theme({
            '&': {
                backgroundColor: 'var(--luker-cm-bg, #ffffff)',
                color: 'var(--luker-cm-fg, #1f2937)',
            },
            '.cm-gutters': {
                backgroundColor: 'var(--luker-cm-gutter-bg, #f3f4f6)',
                color: 'var(--luker-cm-gutter-fg, #6b7280)',
                borderRight: '1px solid var(--luker-cm-border, rgba(15, 23, 42, 0.12))',
            },
            '.cm-activeLineGutter': {
                backgroundColor: 'rgba(15, 23, 42, 0.06)',
                color: '#111827',
            },
            '.cm-activeLine': {
                backgroundColor: 'rgba(15, 23, 42, 0.035)',
            },
            '.cm-selectionBackground, ::selection': {
                backgroundColor: 'rgba(37, 99, 235, 0.18) !important',
            },
            '&.cm-focused .cm-cursor': {
                borderLeftColor: '#111827',
            },
            '.cm-matchingBracket': {
                backgroundColor: 'rgba(37, 99, 235, 0.14)',
                outline: '1px solid rgba(37, 99, 235, 0.35)',
            },
            '.cm-selectionMatch': {
                backgroundColor: 'rgba(234, 179, 8, 0.24)',
            },
        }, { dark: false });
        return [
            cm.syntaxHighlighting(buildLightHighlightStyle(cm)),
            baseChrome,
            lightSurface,
        ];
    }

    const darkSurface = cm.EditorView.theme({
        '&': {
            backgroundColor: 'var(--luker-cm-bg, #1b1e24)',
        },
        '.cm-gutters': {
            borderRight: '1px solid var(--luker-cm-border, var(--SmartThemeBorderColor, rgba(255, 255, 255, 0.12)))',
            backgroundColor: 'var(--luker-cm-gutter-bg, color-mix(in oklab, var(--SmartThemeBlurTintColor, #1e2128) 92%, #000))',
        },
        '.cm-activeLineGutter': {
            backgroundColor: 'rgba(255, 255, 255, 0.09)',
        },
        '.cm-activeLine': {
            backgroundColor: 'rgba(255, 255, 255, 0.045)',
        },
        '.cm-selectionBackground, ::selection': {
            backgroundColor: 'rgba(96, 165, 250, 0.28) !important',
        },
        '&.cm-focused .cm-cursor': {
            borderLeftColor: 'var(--SmartThemeBodyColor, #f8fafc)',
        },
    }, { dark: true });

    return [
        cm.oneDark,
        baseChrome,
        darkSurface,
    ];
}

/**
 * Builds a transaction filter enforcing UTF-16 `maxLength` on user edits while
 * leaving external programmatic `setValue()` updates untouched.
 * @param {any} cm
 * @param {number} maxLength
 * @param {any} externalAnnotation
 * @returns {any}
 */
function buildMaxLengthFilter(cm, maxLength, externalAnnotation) {
    return cm.EditorState.transactionFilter.of((tr) => {
        if (!tr.docChanged || tr.annotation(externalAnnotation)) {
            return tr;
        }
        if (tr.newDoc.length <= maxLength) {
            return tr;
        }
        const changes = [];
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
            changes.push({ from: fromA, to: toA, insertText: inserted.toString() });
        });
        if (changes.length === 1) {
            const c = changes[0];
            const clamped = clampInsertTextForMaxLength({
                currentLength: tr.startState.doc.length,
                from: c.from,
                to: c.to,
                insertText: c.insertText,
                maxLength,
            });
            if (clamped === null) {
                return tr;
            }
            return {
                changes: { from: c.from, to: c.to, insert: clamped },
                selection: { anchor: c.from + clamped.length },
                scrollIntoView: tr.scrollIntoView,
            };
        }
        // Multi-range edit overflowing maxLength: clamp each insertion against remaining budget.
        let totalDeleted = 0;
        for (const c of changes) totalDeleted += Math.max(0, c.to - c.from);
        let budget = Math.max(0, maxLength - (tr.startState.doc.length - totalDeleted));
        const clampedSpecs = [];
        for (const c of changes) {
            const clamped = clampInsertTextForMaxLength({
                currentLength: maxLength - budget,
                from: 0,
                to: 0,
                insertText: c.insertText,
                maxLength,
            });
            const piece = clamped === null ? c.insertText : clamped;
            budget = Math.max(0, budget - piece.length);
            clampedSpecs.push({ from: c.from, to: c.to, insert: piece });
        }
        return { changes: clampedSpecs, scrollIntoView: tr.scrollIntoView };
    });
}

/**
 * Mounts a CodeMirror 6 editor inside `container`.
 *
 * Returns `null` if aborted via `options.signal` or if `container` is detached
 * (unless `allowDetachedMount: true`) before `/codemirror.bundle.js` resolves.
 *
 * @param {HTMLElement} container
 * @param {object} [options]
 * @param {string} [options.value='']
 * @param {string} [options.language]
 * @param {string} [options.filePath]
 * @param {boolean} [options.readOnly=false]
 * @param {string} [options.placeholder]
 * @param {boolean} [options.lineWrapping=true]
 * @param {boolean} [options.lineNumbers=true]
 * @param {boolean} [options.foldGutter=true]
 * @param {number} [options.tabSize=2]
 * @param {boolean} [options.indentWithTab=true]
 * @param {number|null} [options.maxLength=null]
 * @param {'auto'|'light'|'dark'} [options.theme='auto']
 * @param {HTMLElement|null} [options.themeElement=null]
 * @param {(value: string) => void} [options.onChange]
 * @param {(value: string) => void} [options.onSave]
 * @param {any[] | ((cm: any) => any[])} [options.extraExtensions]
 * @param {string} [options.ariaLabel]
 * @param {string} [options.className]
 * @param {AbortSignal} [options.signal]
 * @param {boolean} [options.allowDetachedMount=false]
 * @returns {Promise<object | null>}
 */
export async function createCodeEditor(container, options = {}) {
    if (!container) {
        throw new Error('createCodeEditor: container element is required');
    }
    const {
        value = '',
        language,
        filePath,
        readOnly = false,
        placeholder: placeholderText = '',
        lineWrapping = true,
        lineNumbers: showLineNumbers = true,
        foldGutter: showFoldGutter = true,
        tabSize = 2,
        indentWithTab: allowTabIndent = true,
        maxLength = null,
        theme = 'auto',
        themeElement = null,
        onChange = null,
        onSave = null,
        extraExtensions = null,
        ariaLabel = '',
        className = '',
        signal = null,
        allowDetachedMount = false,
    } = options;

    if (shouldAbortCodeEditorMount({ signal, container, allowDetachedMount })) {
        return null;
    }

    const cm = await loadCodeMirror();

    if (shouldAbortCodeEditorMount({ signal, container, allowDetachedMount })) {
        return null;
    }

    const rootElement = typeof document !== 'undefined' ? document.documentElement : null;
    const resolveCurrentTheme = (explicitTheme = theme) => resolveThemeMode({
        theme: explicitTheme,
        themeElement,
        rootElement,
    });

    const externalUpdateAnnotation = cm.Annotation.define();
    const languageCompartment = new cm.Compartment();
    const themeCompartment = new cm.Compartment();
    const readOnlyCompartment = new cm.Compartment();
    const editableCompartment = new cm.Compartment();
    const readOnlyAttrsCompartment = new cm.Compartment();
    const historyCompartment = new cm.Compartment();
    const lineWrapCompartment = new cm.Compartment();

    let currentMode = resolveCurrentTheme();
    let currentReadOnly = Boolean(readOnly);
    let destroyed = false;

    const host = document.createElement('div');
    host.className = ['luker-cm-host', className].filter(Boolean).join(' ');
    host.dataset.codeEditorMounted = 'true';
    host.dataset.cmTheme = currentMode;

    const syncHostReadOnly = (flag) => {
        host.dataset.readonly = String(Boolean(flag));
        host.setAttribute('aria-readonly', String(Boolean(flag)));
        host.classList.toggle('is-readonly', Boolean(flag));
    };
    syncHostReadOnly(currentReadOnly);

    const buildReadOnlyContentAttrs = (flag) => {
        const attrs = {};
        if (ariaLabel) attrs['aria-label'] = ariaLabel;
        if (flag) attrs.tabindex = '0';
        return cm.EditorView.contentAttributes.of(attrs);
    };

    const keyBindings = [
        ...cm.closeBracketsKeymap,
        ...cm.defaultKeymap,
        ...cm.searchKeymap,
        ...cm.historyKeymap,
        ...cm.foldKeymap,
        ...cm.completionKeymap,
        ...cm.lintKeymap,
    ];
    if (allowTabIndent) {
        keyBindings.push(cm.indentWithTab);
    }
    if (typeof onSave === 'function') {
        keyBindings.unshift({
            key: 'Mod-s',
            preventDefault: true,
            run: (view) => {
                onSave(view.state.doc.toString());
                return true;
            },
        });
    }

    const initialLangId = resolveLanguageId({ language, filePath });
    const extensions = [
        cm.EditorState.phrases.of(buildSearchPhrases()),
        cm.EditorState.tabSize.of(tabSize),
        showLineNumbers ? cm.lineNumbers() : [],
        showLineNumbers ? cm.highlightActiveLineGutter() : [],
        cm.highlightSpecialChars(),
        historyCompartment.of(cm.history()),
        showFoldGutter ? cm.foldGutter() : [],
        cm.drawSelection(),
        cm.dropCursor(),
        cm.EditorState.allowMultipleSelections.of(true),
        cm.indentOnInput(),
        cm.syntaxHighlighting(cm.defaultHighlightStyle, { fallback: true }),
        cm.bracketMatching(),
        cm.closeBrackets(),
        cm.autocompletion(),
        cm.rectangularSelection(),
        cm.crosshairCursor(),
        cm.highlightActiveLine(),
        cm.highlightSelectionMatches(),
        cm.EditorView.domEventHandlers({
            beforeinput(event, view) {
                if (
                    view.state.readOnly
                    || event.isComposing
                    || !event.cancelable
                    || event.inputType !== 'insertText'
                    || typeof event.data !== 'string'
                    || !/[\r\n]/.test(event.data)
                ) {
                    return false;
                }
                event.preventDefault();
                const text = view.state.toText(event.data);
                view.dispatch(view.state.replaceSelection(text), {
                    userEvent: 'input',
                    scrollIntoView: true,
                });
                return true;
            },
            input(event) {
                // Keep internal contenteditable input events from bubbling to
                // document-level delegated form handlers; callers observe edits via onChange.
                event.stopPropagation();
                return false;
            },
        }),
        cm.keymap.of(keyBindings),
        languageCompartment.of(buildLanguageExtension(cm, initialLangId)),
        themeCompartment.of(buildThemeExtensions(cm, currentMode)),
        readOnlyCompartment.of(cm.EditorState.readOnly.of(currentReadOnly)),
        editableCompartment.of(cm.EditorView.editable.of(!currentReadOnly)),
        readOnlyAttrsCompartment.of(buildReadOnlyContentAttrs(currentReadOnly)),
        lineWrapCompartment.of(lineWrapping ? cm.EditorView.lineWrapping : []),
    ];

    if (placeholderText) {
        extensions.push(cm.placeholder(placeholderText));
    }
    if (Number.isFinite(maxLength) && maxLength >= 0) {
        extensions.push(buildMaxLengthFilter(cm, maxLength, externalUpdateAnnotation));
    }
    if (typeof onChange === 'function') {
        extensions.push(cm.EditorView.updateListener.of((update) => {
            if (!update.docChanged) return;
            if (update.transactions.every(tr => Boolean(tr.annotation(externalUpdateAnnotation)))) {
                return;
            }
            onChange(update.state.doc.toString());
        }));
    }
    if (extraExtensions) {
        const extra = typeof extraExtensions === 'function' ? extraExtensions(cm) : extraExtensions;
        if (Array.isArray(extra)) {
            extensions.push(...extra);
        } else if (extra) {
            extensions.push(extra);
        }
    }

    container.replaceChildren(host);

    const view = new cm.EditorView({
        state: cm.EditorState.create({
            doc: String(value ?? ''),
            extensions,
        }),
        parent: host,
    });

    const applyThemeMode = (nextMode) => {
        if (destroyed || nextMode === currentMode) return;
        currentMode = nextMode;
        host.dataset.cmTheme = nextMode;
        view.dispatch({
            effects: themeCompartment.reconfigure(buildThemeExtensions(cm, nextMode)),
        });
    };

    /** @type {MutationObserver | null} */
    let themeObserver = null;
    if (theme === 'auto' && typeof MutationObserver === 'function') {
        const observedTarget = themeElement || rootElement;
        const attrFilter = themeElement ? ['data-theme'] : ['data-theme-luminance'];
        if (observedTarget) {
            themeObserver = new MutationObserver(() => {
                applyThemeMode(resolveCurrentTheme('auto'));
            });
            themeObserver.observe(observedTarget, { attributes: true, attributeFilter: attrFilter });
        }
    }

    const destroy = () => {
        if (destroyed) return;
        destroyed = true;
        themeObserver?.disconnect();
        themeObserver = null;
        if (signal) {
            signal.removeEventListener('abort', destroy);
        }
        view.destroy();
        host.remove();
    };

    if (signal) {
        signal.addEventListener('abort', destroy, { once: true });
    }

    return {
        get view() {
            return view;
        },
        get dom() {
            return host;
        },
        getValue() {
            return view.state.doc.toString();
        },
        setValue(next, opts = {}) {
            if (destroyed) return;
            const nextStr = String(next ?? '');
            const current = view.state.doc.toString();
            const resetHistory = Boolean(opts?.resetHistory);
            if (nextStr !== current) {
                view.dispatch({
                    changes: { from: 0, to: current.length, insert: nextStr },
                    annotations: externalUpdateAnnotation.of(true),
                });
            }
            if (resetHistory) {
                view.dispatch({
                    effects: historyCompartment.reconfigure([]),
                    annotations: externalUpdateAnnotation.of(true),
                });
                view.dispatch({
                    effects: historyCompartment.reconfigure(cm.history()),
                    annotations: externalUpdateAnnotation.of(true),
                });
            }
        },
        setLanguage(spec) {
            if (destroyed) return;
            const langId = resolveLanguageId(spec);
            view.dispatch({
                effects: languageCompartment.reconfigure(buildLanguageExtension(cm, langId)),
            });
        },
        setReadOnly(flag) {
            if (destroyed) return;
            const next = Boolean(flag);
            currentReadOnly = next;
            syncHostReadOnly(next);
            view.dispatch({
                effects: [
                    readOnlyCompartment.reconfigure(cm.EditorState.readOnly.of(next)),
                    editableCompartment.reconfigure(cm.EditorView.editable.of(!next)),
                    readOnlyAttrsCompartment.reconfigure(buildReadOnlyContentAttrs(next)),
                ],
            });
        },
        setTheme(mode) {
            if (mode !== 'light' && mode !== 'dark') return;
            applyThemeMode(mode);
        },
        focus() {
            if (destroyed) return;
            view.focus();
        },
        requestMeasure() {
            if (destroyed) return;
            view.requestMeasure();
        },
        openSearch() {
            if (destroyed) return;
            cm.openSearchPanel(view);
        },
        destroy,
    };
}
