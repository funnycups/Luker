import {
    CODE_EDITOR_PHRASE_SPEC,
    clampInsertTextForMaxLength,
    resolveLanguageId,
    resolveThemeMode,
    shouldAbortCodeEditorMount,
    shouldBlockEscapeClose,
} from '../public/scripts/lib/code-editor-core.js';

describe('code-editor-core', () => {
    describe('resolveLanguageId', () => {
        test('prefers explicit language over filePath', () => {
            expect(resolveLanguageId({ language: 'yaml', filePath: 'foo.json' })).toBe('yaml');
            expect(resolveLanguageId({ language: 'javascript', filePath: 'README.md' })).toBe('javascript');
            expect(resolveLanguageId('json')).toBe('json');
            expect(resolveLanguageId('JS')).toBe('javascript');
            expect(resolveLanguageId('yml')).toBe('yaml');
        });

        test('maps SKILL.md to markdown-frontmatter regardless of directory prefix', () => {
            expect(resolveLanguageId({ filePath: 'SKILL.md' })).toBe('markdown-frontmatter');
            expect(resolveLanguageId({ filePath: 'skills/demo/SKILL.md' })).toBe('markdown-frontmatter');
            expect(resolveLanguageId({ filePath: 'a\\b\\SKILL.md' })).toBe('markdown-frontmatter');
        });

        test('maps common file extensions accurately', () => {
            expect(resolveLanguageId({ filePath: 'config.yaml' })).toBe('yaml');
            expect(resolveLanguageId({ filePath: 'docker-compose.yml' })).toBe('yaml');
            expect(resolveLanguageId({ filePath: 'schema.json' })).toBe('json');
            expect(resolveLanguageId({ filePath: 'tsconfig.jsonc' })).toBe('json');
            expect(resolveLanguageId({ filePath: 'index.js' })).toBe('javascript');
            expect(resolveLanguageId({ filePath: 'index.mjs' })).toBe('javascript');
            expect(resolveLanguageId({ filePath: 'index.cjs' })).toBe('javascript');
            expect(resolveLanguageId({ filePath: 'app.jsx' })).toBe('jsx');
            expect(resolveLanguageId({ filePath: 'types.ts' })).toBe('typescript');
            expect(resolveLanguageId({ filePath: 'view.tsx' })).toBe('tsx');
            expect(resolveLanguageId({ filePath: 'theme.css' })).toBe('css');
            expect(resolveLanguageId({ filePath: 'index.html' })).toBe('html');
            expect(resolveLanguageId({ filePath: 'page.htm' })).toBe('html');
            expect(resolveLanguageId({ filePath: 'icon.svg' })).toBe('html');
            expect(resolveLanguageId({ filePath: 'references/notes.md' })).toBe('markdown');
            expect(resolveLanguageId({ filePath: 'README.markdown' })).toBe('markdown');
        });

        test('returns plain for unknown or missing specs', () => {
            expect(resolveLanguageId({ filePath: 'notes.txt' })).toBe('plain');
            expect(resolveLanguageId({ filePath: '' })).toBe('plain');
            expect(resolveLanguageId(null)).toBe('plain');
            expect(resolveLanguageId(undefined)).toBe('plain');
        });
    });

    describe('resolveThemeMode', () => {
        test('honors explicit light or dark mode', () => {
            expect(resolveThemeMode({ theme: 'light', rootElement: { dataset: { themeLuminance: 'dark' } } })).toBe('light');
            expect(resolveThemeMode({ theme: 'dark', rootElement: { dataset: { themeLuminance: 'light' } } })).toBe('dark');
        });

        test('reads themeElement data-theme including LukerWindow theme names', () => {
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'light' } } })).toBe('light');
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'mist' } } })).toBe('light');
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'latte' } } })).toBe('light');
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'dark' } } })).toBe('dark');
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'ocean' } } })).toBe('dark');
            expect(resolveThemeMode({ theme: 'auto', themeElement: { dataset: { theme: 'dusk' } } })).toBe('dark');
        });

        test('falls back to rootElement dataset.themeLuminance and defaults to dark', () => {
            expect(resolveThemeMode({ theme: 'auto', rootElement: { dataset: { themeLuminance: 'light' } } })).toBe('light');
            expect(resolveThemeMode({ theme: 'auto', rootElement: { dataset: { themeLuminance: 'dark' } } })).toBe('dark');
            expect(resolveThemeMode({})).toBe('dark');
        });
    });

    describe('clampInsertTextForMaxLength', () => {
        test('returns null when resulting length fits within maxLength', () => {
            expect(clampInsertTextForMaxLength({
                currentLength: 10,
                from: 10,
                to: 10,
                insertText: 'hello',
                maxLength: 20,
            })).toBeNull();
        });

        test('clamps plain ASCII paste exceeding maxLength', () => {
            expect(clampInsertTextForMaxLength({
                currentLength: 9995,
                from: 9995,
                to: 9995,
                insertText: '0123456789',
                maxLength: 10000,
            })).toBe('01234');
        });

        test('accounts for replaced selection length', () => {
            expect(clampInsertTextForMaxLength({
                currentLength: 9995,
                from: 9990,
                to: 9995,
                insertText: '0123456789abc',
                maxLength: 10000,
            })).toBe('0123456789');
        });

        test('avoids splitting UTF-16 surrogate pairs when clamping CJK/emoji paste', () => {
            expect(clampInsertTextForMaxLength({
                currentLength: 9999,
                from: 9999,
                to: 9999,
                insertText: '😀a',
                maxLength: 10000,
            })).toBe('');
            expect(clampInsertTextForMaxLength({
                currentLength: 9997,
                from: 9997,
                to: 9997,
                insertText: '中😀文',
                maxLength: 10000,
            })).toBe('中😀');
            expect(clampInsertTextForMaxLength({
                currentLength: 9998,
                from: 9998,
                to: 9998,
                insertText: '中😀文',
                maxLength: 10000,
            })).toBe('中');
        });

        test('allows deletions when already at limit', () => {
            expect(clampInsertTextForMaxLength({
                currentLength: 10000,
                from: 9990,
                to: 10000,
                insertText: '',
                maxLength: 10000,
            })).toBeNull();
        });
    });

    describe('CODE_EDITOR_PHRASE_SPEC', () => {
        test('lists all 17 @codemirror/search phrases with unique codeEditor_* i18n keys', () => {
            expect(CODE_EDITOR_PHRASE_SPEC).toHaveLength(17);
            const cmKeys = new Set(CODE_EDITOR_PHRASE_SPEC.map(p => p.cmKey));
            const i18nKeys = new Set(CODE_EDITOR_PHRASE_SPEC.map(p => p.i18nKey));
            expect(cmKeys.size).toBe(17);
            expect(i18nKeys.size).toBe(17);
            for (const entry of CODE_EDITOR_PHRASE_SPEC) {
                expect(entry.i18nKey.startsWith('codeEditor_')).toBe(true);
            }
            expect(cmKeys.has('Find')).toBe(true);
            expect(cmKeys.has('Replace')).toBe(true);
            expect(cmKeys.has('match case')).toBe(true);
            expect(cmKeys.has('Go to line')).toBe(true);
            expect(cmKeys.has('replaced $ matches')).toBe(true);
        });
    });

    describe('shouldBlockEscapeClose', () => {
        test('returns true when target is inside .cm-editor with open .cm-panels or .cm-tooltip', () => {
            const withPanel = {
                closest: (sel) => (sel === '.cm-editor'
                    ? { querySelector: (q) => (q.includes('.cm-panels') ? {} : null) }
                    : null),
            };
            const withTooltip = {
                closest: (sel) => (sel === '.cm-editor'
                    ? { querySelector: (q) => (q.includes('.cm-tooltip') ? {} : null) }
                    : null),
            };
            expect(shouldBlockEscapeClose(withPanel)).toBe(true);
            expect(shouldBlockEscapeClose(withTooltip)).toBe(true);
        });

        test('returns false when no panel/tooltip is open or target is outside .cm-editor', () => {
            const plainEditor = {
                closest: (sel) => (sel === '.cm-editor' ? { querySelector: () => null } : null),
            };
            const outside = { closest: () => null };
            expect(shouldBlockEscapeClose(plainEditor)).toBe(false);
            expect(shouldBlockEscapeClose(outside)).toBe(false);
            expect(shouldBlockEscapeClose(null)).toBe(false);
        });
    });

    describe('shouldAbortCodeEditorMount', () => {
        test('aborts when signal is aborted or detached without allowDetachedMount', () => {
            expect(shouldAbortCodeEditorMount({ signal: { aborted: true }, container: { isConnected: true } })).toBe(true);
            expect(shouldAbortCodeEditorMount({ signal: { aborted: false }, container: { isConnected: false } })).toBe(true);
            expect(shouldAbortCodeEditorMount({ signal: { aborted: false }, container: { isConnected: false }, allowDetachedMount: true })).toBe(false);
            expect(shouldAbortCodeEditorMount({ signal: { aborted: true }, container: { isConnected: false }, allowDetachedMount: true })).toBe(true);
            expect(shouldAbortCodeEditorMount({ container: { isConnected: true } })).toBe(false);
        });
    });
});
