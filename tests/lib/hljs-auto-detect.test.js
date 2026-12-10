import { describe, test, expect } from '@jest/globals';
import hljs from 'highlight.js';
import xml from 'highlight.js/lib/languages/xml';
import javascript from 'highlight.js/lib/languages/javascript';
import css from 'highlight.js/lib/languages/css';
import plaintext from 'highlight.js/lib/languages/plaintext';
import subunit from 'highlight.js/lib/languages/subunit';
import {
    HLJS_AUTO_DETECT_SAMPLE_CHARS,
    installHljsAutoDetectGuard,
} from '../../public/scripts/lib/hljs-auto-detect.js';

function createRealHljsInstance() {
    const instance = hljs.newInstance();
    instance.registerLanguage('xml', xml);
    instance.registerLanguage('javascript', javascript);
    instance.registerLanguage('css', css);
    instance.registerLanguage('plaintext', plaintext);
    instance.registerLanguage('subunit', subunit);
    return instance;
}

function createFakeCodeElement(text, { className = '', parentClassName = '' } = {}) {
    const classes = new Set(className.split(/\s+/).filter(Boolean));
    const el = {
        textContent: text,
        innerHTML: '',
        children: [],
        dataset: {},
        parentNode: parentClassName ? { className: parentClassName } : null,
        get className() {
            return Array.from(classes).join(' ');
        },
        set className(value) {
            classes.clear();
            for (const part of String(value || '').split(/\s+/)) {
                if (part) classes.add(part);
            }
        },
        classList: {
            add(...names) {
                for (const name of names) {
                    if (name) classes.add(name);
                }
            },
            contains(name) {
                return classes.has(name);
            },
        },
    };
    return el;
}

describe('lib/hljs-auto-detect', () => {
    test('detects language from leading sample for large untagged HTML with base64 payload and highlights full text', () => {
        const guarded = createRealHljsInstance();
        const seenAutoInputs = [];
        const origAuto = guarded.highlightAuto.bind(guarded);
        guarded.highlightAuto = (code, subset) => {
            seenAutoInputs.push(code.length);
            return origAuto(code, subset);
        };
        installHljsAutoDetectGuard(guarded);

        const base64Payload = 'A'.repeat(120_000);
        const doc = `<!doctype html>\n<html>\n<head><title>Album</title></head>\n<body><img src="data:image/png;base64,${base64Payload}"><p>tail-marker</p></body>\n</html>`;
        const el = createFakeCodeElement(doc);

        guarded.highlightElement(el);

        expect(seenAutoInputs).toEqual([HLJS_AUTO_DETECT_SAMPLE_CHARS]);
        expect(el.classList.contains('language-xml')).toBe(true);
        expect(el.classList.contains('hljs')).toBe(true);
        expect(el.dataset.highlighted).toBe('yes');
        expect(el.innerHTML).toContain('tail-marker');
        expect(el.innerHTML).toContain(base64Payload);
    });

    test('classifies large untagged HTML correctly against full bundled grammar set without subunit misclassification', () => {
        installHljsAutoDetectGuard(hljs);

        const base64Payload = 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(20_000);
        const doc = `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Demo</title></head>\n<body><img src="data:image/png;base64,${base64Payload}"><footer>end</footer></body>\n</html>`;
        const el = createFakeCodeElement(doc);

        hljs.highlightElement(el);

        expect(el.classList.contains('language-xml')).toBe(true);
        expect(el.classList.contains('hljs')).toBe(true);
        expect(el.dataset.highlighted).toBe('yes');
        expect(el.innerHTML).toContain('footer');
        expect(el.innerHTML).toContain(base64Payload);
    });

    test('leaves small untagged code blocks on standard highlightElement path', () => {
        const guarded = createRealHljsInstance();
        const seenAutoInputs = [];
        const origAuto = guarded.highlightAuto.bind(guarded);
        guarded.highlightAuto = (code, subset) => {
            seenAutoInputs.push(code.length);
            return origAuto(code, subset);
        };
        installHljsAutoDetectGuard(guarded);

        const snippet = 'function greet(name) { return `hi ${name}`; }';
        const el = createFakeCodeElement(snippet);

        guarded.highlightElement(el);

        expect(seenAutoInputs).toEqual([]);
        expect(el.classList.contains('hljs')).toBe(true);
        expect(el.dataset.highlighted).toBe('yes');
    });

    test('skips auto-detection when explicit language, parent language, or nohighlight class is present', () => {
        const guarded = createRealHljsInstance();
        let autoCalls = 0;
        const origAuto = guarded.highlightAuto.bind(guarded);
        guarded.highlightAuto = (code, subset) => {
            autoCalls++;
            return origAuto(code, subset);
        };
        installHljsAutoDetectGuard(guarded);

        const payload = 'const x = "' + 'z'.repeat(10_000) + '";';

        const explicitEl = createFakeCodeElement(payload, { className: 'language-javascript' });
        guarded.highlightElement(explicitEl);
        expect(explicitEl.classList.contains('language-javascript')).toBe(true);

        const parentLangEl = createFakeCodeElement(payload, { parentClassName: 'lang-javascript' });
        guarded.highlightElement(parentLangEl);
        expect(parentLangEl.dataset.highlighted).toBe('yes');

        const bareClassEl = createFakeCodeElement(payload, { className: 'javascript' });
        guarded.highlightElement(bareClassEl);
        expect(bareClassEl.dataset.highlighted).toBe('yes');

        const noHighlightEl = createFakeCodeElement(payload, { className: 'nohighlight' });
        guarded.highlightElement(noHighlightEl);
        expect(noHighlightEl.dataset.highlighted).toBeUndefined();

        const unknownLangEl = createFakeCodeElement(payload, { className: 'language-unknownlangxyz' });
        guarded.highlightElement(unknownLangEl);
        expect(unknownLangEl.dataset.highlighted).toBeUndefined();

        expect(autoCalls).toBe(0);
    });

    test('falls back to language-plaintext for large whitespace-only untagged blocks', () => {
        const guarded = createRealHljsInstance();
        let autoCalls = 0;
        const origAuto = guarded.highlightAuto.bind(guarded);
        guarded.highlightAuto = (code, subset) => {
            autoCalls++;
            return origAuto(code, subset);
        };
        installHljsAutoDetectGuard(guarded);

        const el = createFakeCodeElement(' '.repeat(HLJS_AUTO_DETECT_SAMPLE_CHARS + 100));
        guarded.highlightElement(el);

        expect(autoCalls).toBe(0);
        expect(el.classList.contains('language-plaintext')).toBe(true);
        expect(el.dataset.highlighted).toBe('yes');
    });

    test('does not double-wrap when installed twice and preserves outer wrappers added afterward', () => {
        const guarded = createRealHljsInstance();
        installHljsAutoDetectGuard(guarded);
        const firstWrapped = guarded.highlightElement;
        installHljsAutoDetectGuard(guarded);
        expect(guarded.highlightElement).toBe(firstWrapped);

        let outerCalled = 0;
        const inner = guarded.highlightElement;
        guarded.highlightElement = (el) => {
            outerCalled++;
            return inner(el);
        };

        const el = createFakeCodeElement('<!doctype html><html><body>' + 'a'.repeat(10_000) + '</body></html>');
        guarded.highlightElement(el);
        expect(outerCalled).toBe(1);
        expect(el.classList.contains('language-xml')).toBe(true);
    });
});
