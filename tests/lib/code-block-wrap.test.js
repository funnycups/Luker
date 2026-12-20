import { describe, expect, test } from '@jest/globals';
import {
    CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD,
    CODE_WRAP_ATTR,
    applyCodeBlockWrapSafety,
    applyCodeBlockWrapState,
    hasLongUnwrappedLine,
    isCodeBlockWrapped,
    shouldSoftWrapCodeBlock,
} from '../../public/scripts/lib/code-block-wrap.js';

function createFakeCodeEl(text) {
    const attrs = new Map();
    return {
        textContent: text,
        setAttribute(name, value) {
            attrs.set(name, String(value));
        },
        getAttribute(name) {
            return attrs.has(name) ? attrs.get(name) : null;
        },
        hasAttribute(name) {
            return attrs.has(name);
        },
    };
}

describe('lib/code-block-wrap', () => {
    test('soft-wraps normal YAML, code, and multi-line blocks exceeding threshold in total length', () => {
        const yaml = [
            'output_preferences:',
            '  format:',
            '    - 结构清晰',
            '    - 适配手机阅读',
            '  principle: "少空话，多细节"',
            'current_task_status:',
            '  next_step: "等待用户提供附件或创作需求"',
        ].join('\n');

        expect(hasLongUnwrappedLine(yaml)).toBe(false);
        expect(shouldSoftWrapCodeBlock(yaml)).toBe(true);

        // Many normal lines whose total length far exceeds the single-line threshold
        const manyShortLines = Array.from({ length: 400 }, (_, i) => `line_${i}: "normal readable text"`).join('\n');
        expect(manyShortLines.length).toBeGreaterThan(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD);
        expect(hasLongUnwrappedLine(manyShortLines)).toBe(false);
        expect(shouldSoftWrapCodeBlock(manyShortLines)).toBe(true);

        // Long natural-language CJK paragraph below threshold still soft-wraps
        const cjkParagraph = '这是一段没有空格的中文设定说明。'.repeat(200);
        expect(cjkParagraph.length).toBeLessThan(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD);
        expect(shouldSoftWrapCodeBlock(cjkParagraph)).toBe(true);
    });

    test('disables default soft wrap when any single line exceeds threshold (LF and CRLF)', () => {
        const atBoundary = 'a'.repeat(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD);
        expect(hasLongUnwrappedLine(atBoundary)).toBe(false);
        expect(shouldSoftWrapCodeBlock(atBoundary)).toBe(true);

        const overBoundary = 'a'.repeat(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD + 1);
        expect(hasLongUnwrappedLine(overBoundary)).toBe(true);
        expect(shouldSoftWrapCodeBlock(overBoundary)).toBe(false);

        const embeddedBase64Html = `<!doctype html>\r\n<html>\r\n<body><img src="data:image/png;base64,${'A'.repeat(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD + 100)}"></body>\r\n</html>`;
        expect(hasLongUnwrappedLine(embeddedBase64Html)).toBe(true);
        expect(shouldSoftWrapCodeBlock(embeddedBase64Html)).toBe(false);

        const trailingLongLine = `header\n${'x'.repeat(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD + 1)}`;
        expect(hasLongUnwrappedLine(trailingLongLine)).toBe(true);
    });

    test('applies and reads data-code-wrap attribute consistently', () => {
        const el = createFakeCodeEl('name: Eno');
        expect(isCodeBlockWrapped(el)).toBe(true);

        applyCodeBlockWrapState(el, false);
        expect(el.getAttribute(CODE_WRAP_ATTR)).toBe('off');
        expect(isCodeBlockWrapped(el)).toBe(false);

        applyCodeBlockWrapState(el, true);
        expect(el.getAttribute(CODE_WRAP_ATTR)).toBe('on');
        expect(isCodeBlockWrapped(el)).toBe(true);
    });

    test('applyCodeBlockWrapSafety marks only code blocks with long lines as off', () => {
        const normalCode = createFakeCodeEl('name: Eno\nrole: assistant');
        const longLineCode = createFakeCodeEl('<!doctype html>\n' + 'B'.repeat(CODE_BLOCK_SOFT_WRAP_LINE_THRESHOLD + 50));
        const root = {
            querySelectorAll(selector) {
                return selector === 'pre code' ? [normalCode, longLineCode] : [];
            },
        };

        applyCodeBlockWrapSafety(root);

        expect(normalCode.hasAttribute(CODE_WRAP_ATTR)).toBe(false);
        expect(longLineCode.getAttribute(CODE_WRAP_ATTR)).toBe('off');
    });
});
