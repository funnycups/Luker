/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';

import {
    renderTemplateParts,
    createBehaviorSummary,
} from '../../public/scripts/lens-shared/behavior-summary.js';

function makeField(key, tag = 'input', attrs = {}) {
    const wrap = document.createElement('div');
    wrap.dataset.fieldKey = key;
    const ctl = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'text') ctl.textContent = v;
        else ctl.setAttribute(k, v);
    }
    wrap.appendChild(ctl);
    return { wrap, ctl };
}

beforeEach(() => {
    document.body.innerHTML = '';
    jest.useRealTimers();
});

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('renderTemplateParts', () => {
    test('splits literal text and placeholders into Text nodes, interactive buttons, and readonly spans', () => {
        const parts = renderTemplateParts('Runs ${mode} every ${count} turns (${note}).', {
            mode: { text: 'auto', tone: 'on', field: 'autoEnabled' },
            count: { text: 3, tone: 'accent', fields: ['cadence', 'batch'] },
            note: { text: 'read only', tone: 'off', field: null },
        });

        expect(parts).toHaveLength(7);
        expect(parts[0]).toBeInstanceOf(Text);
        expect(parts[0].textContent).toBe('Runs ');

        const modeBtn = parts[1];
        expect(modeBtn.tagName).toBe('BUTTON');
        expect(modeBtn.type).toBe('button');
        expect(modeBtn.className).toBe('luker-bsum-tok is-on');
        expect(modeBtn.dataset.bsumFields).toBe('autoEnabled');
        expect(modeBtn.textContent).toBe('auto');

        expect(parts[2]).toBeInstanceOf(Text);
        expect(parts[2].textContent).toBe(' every ');

        const countBtn = parts[3];
        expect(countBtn.tagName).toBe('BUTTON');
        expect(countBtn.className).toBe('luker-bsum-tok is-accent');
        expect(countBtn.dataset.bsumFields).toBe('cadence,batch');
        expect(countBtn.textContent).toBe('3');

        expect(parts[4]).toBeInstanceOf(Text);
        expect(parts[4].textContent).toBe(' turns (');

        const noteSpan = parts[5];
        expect(noteSpan.tagName).toBe('SPAN');
        expect(noteSpan.className).toBe('luker-bsum-tok is-off is-readonly');
        expect(noteSpan.hasAttribute('data-bsum-fields')).toBe(false);
        expect(noteSpan.textContent).toBe('read only');

        expect(parts[6]).toBeInstanceOf(Text);
        expect(parts[6].textContent).toBe(').');
    });

    test('throws loud error when a template placeholder has no matching own property in tokens', () => {
        expect(() => renderTemplateParts('Value: ${missingKey}', {})).toThrow(
            'behavior-summary: missing token "missingKey"',
        );
        expect(() => renderTemplateParts('Value: ${missingKey}')).toThrow(
            'behavior-summary: missing token "missingKey"',
        );
        expect(() => renderTemplateParts('Value: ${toString}', {})).toThrow(
            'behavior-summary: missing token "toString"',
        );
        expect(() => renderTemplateParts('Value: ${missingKey}', { missingKey: undefined })).toThrow(
            'behavior-summary: missing token "missingKey"',
        );
    });

    test('Review Focus #1: token text containing HTML and ${other} renders as literal textContent with zero child elements or recursive interpolation', () => {
        const hostile = '<img src=x onerror=1> and ${other}';
        const parts = renderTemplateParts('Label: ${slot}', {
            slot: { text: hostile, tone: 'warn', field: 'name' },
            other: { text: 'SHOULD_NOT_INTERPOLATE', tone: 'on', field: 'other' },
        });

        expect(parts).toHaveLength(2);
        const btn = parts[1];
        expect(btn.tagName).toBe('BUTTON');
        expect(btn.children.length).toBe(0);
        expect(btn.querySelector('img')).toBeNull();
        expect(btn.textContent).toBe(hostile);
    });
});

describe('createBehaviorSummary', () => {
    test('dormantFields marks field wrappers with .luker-bsum-field-dormant and clears them on update()', () => {
        const section = document.createElement('div');
        const { wrap: w1 } = makeField('alpha', 'input');
        const { wrap: w2 } = makeField('beta', 'input');
        section.append(w1, w2);

        let dormant = ['alpha', 'beta'];
        const summary = createBehaviorSummary({
            scopeEl: section,
            build: () => ({
                tone: dormant.length ? 'dormant' : 'active',
                dormantFields: dormant,
                rows: [
                    {
                        role: 'Config',
                        template: '${a} ${b}',
                        tokens: {
                            a: { text: 'A', field: 'alpha' },
                            b: { text: 'B', field: 'beta' },
                        },
                    },
                ],
            }),
        });

        document.body.append(summary.el, section);
        expect(w1.classList.contains('luker-bsum-field-dormant')).toBe(true);
        expect(w2.classList.contains('luker-bsum-field-dormant')).toBe(true);

        dormant = ['beta'];
        summary.update();
        expect(w1.classList.contains('luker-bsum-field-dormant')).toBe(false);
        expect(w2.classList.contains('luker-bsum-field-dormant')).toBe(true);

        dormant = [];
        summary.update();
        expect(w1.classList.contains('luker-bsum-field-dormant')).toBe(false);
        expect(w2.classList.contains('luker-bsum-field-dormant')).toBe(false);

        summary.destroy();
    });

    test('honors SummaryWarning.severity and SummaryRow.tone classes', () => {
        const summary = createBehaviorSummary({
            build: () => ({
                tone: 'warn',
                rows: [
                    { role: 'Off', template: 'Disabled feature', tone: 'off' },
                    { role: 'Warn', template: 'Potential overlap', tone: 'warn' },
                ],
                warnings: [
                    { severity: 'danger', text: 'Critical conflict.' },
                    { severity: 'warn', text: 'Minor caveat.' },
                ],
            }),
        });

        const rows = summary.el.querySelectorAll('.luker-bsum-row');
        expect(rows).toHaveLength(2);
        expect(rows[0].classList.contains('is-off')).toBe(true);
        expect(rows[1].classList.contains('is-warn')).toBe(true);

        const warnings = summary.el.querySelectorAll('.luker-bsum-warn');
        expect(warnings).toHaveLength(2);
        expect(warnings[0].classList.contains('is-danger')).toBe(true);
        expect(warnings[1].classList.contains('is-warn')).toBe(true);

        summary.destroy();
    });

});
