/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import './_mocks/luker-zh.js';
import { describe, test, expect } from '@jest/globals';
import { renderTemplateParts } from '../../../public/scripts/lens-shared/behavior-summary.js';
import {
    buildOrchDefaultModelSummary,
    buildOrchRuntimeLimitsSummary,
    buildOrchCrossModeLimitsSummary,
    buildOrchCapsuleSummary,
    buildOrchToolsSummary,
    buildOrchLorebookFilterSummary,
} from '../../../public/scripts/extensions/orchestrator/lens/model/behavior-summary-models.js';

function renderModel(model) {
    expect(model).toBeTruthy();
    const rowTexts = (model.rows || []).map((row) => {
        const parts = renderTemplateParts(row.template, row.tokens);
        return {
            role: row.role,
            tone: row.tone || '',
            text: parts.map(p => p.textContent).join(''),
            parts,
        };
    });
    const warningTexts = (model.warnings || []).map((warn) => {
        const parts = renderTemplateParts(warn.template, warn.tokens);
        return {
            severity: warn.severity || 'warn',
            text: parts.map(p => p.textContent).join(''),
            parts,
        };
    });
    const fullText = [
        ...rowTexts.map(r => `${r.role}: ${r.text}`),
        ...warningTexts.map(w => w.text),
    ].join('\n');
    expect(fullText).not.toContain('NaN');
    expect(fullText).not.toContain('undefined');
    return {
        rowTexts,
        warningTexts,
        fullText,
        allParts: [...rowTexts.flatMap(r => r.parts), ...warningTexts.flatMap(w => w.parts)],
    };
}

function tokenFieldKeys(model) {
    const keys = new Set();
    for (const row of model?.rows || []) {
        for (const tok of Object.values(row.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach(k => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    for (const warn of model?.warnings || []) {
        for (const tok of Object.values(warn.tokens || {})) {
            if (Array.isArray(tok?.field)) tok.field.forEach(k => keys.add(k));
            else if (tok?.field) keys.add(tok.field);
        }
    }
    return keys;
}

const BASE_VALUES = {
    llmNodeApiPresetName: 'MainAPI',
    llmNodePresetName: 'MainPreset',
    includeWorldInfoWithPreset: true,
    nodeIterationMaxRounds: 40,
    reviewRerunMaxRounds: 2,
    maxRecentMessages: 14,
    toolCallRetryMax: 2,
    rpmLimit: 0,
    capsuleInjectPosition: '6',
    capsuleInjectDepth: 0,
    capsuleInjectRole: '0',
    capsuleCustomInstruction: 'Follow the orchestration guidance below and prioritize it when drafting the next in-character reply.',
};

describe('buildOrchDefaultModelSummary (2A)', () => {
    test('marks includeWorldInfoWithPreset active in spec/agenda/single and dormant in loop/director', () => {
        for (const mode of ['spec', 'agenda', 'single']) {
            const activeModel = buildOrchDefaultModelSummary({ mode, values: BASE_VALUES });
            expect(activeModel.dormantFields || []).not.toContain('includeWorldInfoWithPreset');
            const renderedOn = renderModel(activeModel);
            expect(renderedOn.fullText).toContain('MainAPI');
            expect(renderedOn.fullText).toContain('MainPreset');
            expect(tokenFieldKeys(activeModel).has('includeWorldInfoWithPreset')).toBe(true);

            const offModel = buildOrchDefaultModelSummary({
                mode,
                values: { ...BASE_VALUES, llmNodeApiPresetName: '', llmNodePresetName: '', includeWorldInfoWithPreset: false },
            });
            expect(offModel.dormantFields || []).not.toContain('includeWorldInfoWithPreset');
            renderModel(offModel);
        }

        for (const mode of ['loop', 'director']) {
            const model = buildOrchDefaultModelSummary({ mode, values: BASE_VALUES });
            expect(model.dormantFields || []).toContain('includeWorldInfoWithPreset');
            const rendered = renderModel(model);
            expect(rendered.rowTexts[1].tone).toBe('off');
            expect(tokenFieldKeys(model).has('includeWorldInfoWithPreset')).toBe(true);
        }
    });
});

describe('buildOrchRuntimeLimitsSummary (2B)', () => {
    test('covers all 5 modes accurately including director concurrency/discardOnAbort and agenda profile.limits', () => {
        // director
        const dirPreserve = buildOrchRuntimeLimitsSummary({
            mode: 'director',
            profile: { maxRounds: 25, maxConcurrentSubagents: 3, maxTotalSubagentRuns: 12, discardOnAbort: false },
            values: BASE_VALUES,
        });
        const dirPreserveText = renderModel(dirPreserve).fullText;
        expect(dirPreserveText).toContain('25');
        expect(dirPreserveText).toContain('3');
        expect(dirPreserveText).toContain('12');
        expect(tokenFieldKeys(dirPreserve)).toEqual(new Set(['maxRounds', 'maxConcurrentSubagents', 'maxTotalSubagentRuns', 'discardOnAbort']));

        const dirDiscard = buildOrchRuntimeLimitsSummary({
            mode: 'director',
            profile: { maxRounds: 25, maxConcurrentSubagents: 3, maxTotalSubagentRuns: 12, discardOnAbort: true },
            values: BASE_VALUES,
        });
        const dirDiscardText = renderModel(dirDiscard).fullText;
        expect(dirDiscardText).not.toBe(dirPreserveText);

        // agenda
        const agenda = buildOrchRuntimeLimitsSummary({
            mode: 'agenda',
            profile: { limits: { plannerMaxRounds: 8, maxConcurrentAgents: 5, maxTotalRuns: 30 } },
            values: BASE_VALUES,
        });
        const agendaText = renderModel(agenda).fullText;
        expect(agendaText).toContain('8');
        expect(agendaText).toContain('5');
        expect(agendaText).toContain('30');
        expect(tokenFieldKeys(agenda)).toEqual(new Set(['plannerMaxRounds', 'maxConcurrentAgents', 'maxTotalRuns']));

        // loop
        const loop = buildOrchRuntimeLimitsSummary({
            mode: 'loop',
            profile: { max_rounds: 18 },
            values: BASE_VALUES,
        });
        const loopText = renderModel(loop).fullText;
        expect(loopText).toContain('18');
        expect(loopText).toContain('3');
        expect(tokenFieldKeys(loop)).toEqual(new Set(['max_rounds']));

        // spec
        const specActive = buildOrchRuntimeLimitsSummary({
            mode: 'spec',
            profile: {},
            values: { ...BASE_VALUES, nodeIterationMaxRounds: 35, reviewRerunMaxRounds: 4 },
        });
        const specActiveText = renderModel(specActive).fullText;
        expect(specActiveText).toContain('35');
        expect(specActiveText).toContain('4');
        expect(specActive.dormantFields || []).toEqual([]);

        const specZeroRerun = buildOrchRuntimeLimitsSummary({
            mode: 'spec',
            profile: {},
            values: { ...BASE_VALUES, nodeIterationMaxRounds: 35, reviewRerunMaxRounds: 0 },
        });
        const specZeroText = renderModel(specZeroRerun).fullText;
        expect(specZeroText).toContain('0');
        expect(specZeroText).not.toBe(specActiveText);

        // single
        const single = buildOrchRuntimeLimitsSummary({
            mode: 'single',
            profile: {},
            values: { ...BASE_VALUES, nodeIterationMaxRounds: 22, reviewRerunMaxRounds: 2 },
        });
        const singleText = renderModel(single).fullText;
        expect(singleText).toContain('22');
        expect(single.dormantFields || []).toContain('reviewRerunMaxRounds');
    });
});

describe('buildOrchCrossModeLimitsSummary (2C)', () => {
    test('marks maxRecentMessages dormant in loop/director and rpmLimit dormant in director', () => {
        for (const mode of ['spec', 'agenda', 'single']) {
            const m = buildOrchCrossModeLimitsSummary({ mode, values: { ...BASE_VALUES, rpmLimit: 12 } });
            expect(m.dormantFields || []).toEqual([]);
            const text = renderModel(m).fullText;
            expect(text).toContain('14');
            expect(text).toContain('2');
            expect(text).toContain('12');
        }

        const loop = buildOrchCrossModeLimitsSummary({ mode: 'loop', values: { ...BASE_VALUES, rpmLimit: 10 } });
        expect(loop.dormantFields || []).toEqual(['maxRecentMessages']);
        expect(renderModel(loop).fullText).toContain('10');

        const director = buildOrchCrossModeLimitsSummary({ mode: 'director', values: { ...BASE_VALUES, rpmLimit: 10 } });
        expect(new Set(director.dormantFields || [])).toEqual(new Set(['maxRecentMessages', 'rpmLimit']));
        renderModel(director);
    });
});

describe('buildOrchCapsuleSummary (2D)', () => {
    const positionLabels = {
        '0': '角色定义前',
        '6': '聊天深度',
    };
    const roleLabels = {
        '0': 'System',
        '1': 'User',
    };

    test('includes depth and role at atDepth and omits them for fixed positions', () => {
        const atDepthModel = buildOrchCapsuleSummary({
            values: {
                capsuleInjectPosition: '6',
                capsuleInjectDepth: 3,
                capsuleInjectRole: '1',
                capsuleCustomInstruction: 'Custom instruction here.',
            },
            positionLabels,
            roleLabels,
        });
        const atDepthText = renderModel(atDepthModel).fullText;
        expect(atDepthText).toContain('聊天深度');
        expect(atDepthText).toContain('3');
        expect(atDepthText).toContain('User');
        expect(tokenFieldKeys(atDepthModel)).toEqual(new Set([
            'capsuleInjectPosition',
            'capsuleInjectDepth',
            'capsuleInjectRole',
            'capsuleCustomInstruction',
        ]));

        const beforeModel = buildOrchCapsuleSummary({
            values: {
                capsuleInjectPosition: '0',
                capsuleInjectDepth: 3,
                capsuleInjectRole: '1',
                capsuleCustomInstruction: '',
            },
            positionLabels,
            roleLabels,
        });
        const beforeText = renderModel(beforeModel).fullText;
        expect(beforeText).toContain('角色定义前');
        expect(tokenFieldKeys(beforeModel)).toEqual(new Set([
            'capsuleInjectPosition',
            'capsuleCustomInstruction',
        ]));
    });
});

describe('buildOrchToolsSummary & buildOrchLorebookFilterSummary (2E)', () => {
    test('tools summary counts enabled defaults, renders override count as field: null span, and works across all 5 modes', () => {
        for (const mode of ['spec', 'agenda', 'director']) {
            const m = buildOrchToolsSummary({
                mode,
                defaultTools: { note: { open: true, close: false }, chat: { read_range: true, search: true } },
                agentOverrideCount: 1,
                totalAgents: 4,
            });
            const rendered = renderModel(m);
            const readonlySpans = rendered.allParts.filter(p => p.tagName === 'SPAN' && p.classList.contains('is-readonly'));
            expect(rendered.fullText).toContain('3');
            expect(rendered.fullText).toContain('1');
            expect(rendered.fullText).toContain('4');
            expect(readonlySpans.length).toBeGreaterThanOrEqual(1);
            expect(tokenFieldKeys(m).has('defaultTools')).toBe(true);
        }

        const loopModel = buildOrchToolsSummary({
            mode: 'loop',
            defaultTools: { note: { open: true }, chat: { search: true } },
        });
        expect(renderModel(loopModel).fullText).toContain('2');
        expect(tokenFieldKeys(loopModel).has('defaultTools')).toBe(true);

        const singleModel = buildOrchToolsSummary({ mode: 'single', defaultTools: null });
        expect(singleModel.tone).toBe('dormant');
        renderModel(singleModel);

        const specNull = buildOrchToolsSummary({
            mode: 'spec',
            defaultTools: null,
            agentOverrideCount: 0,
            totalAgents: 3,
        });
        const renderedNull = renderModel(specNull);
        expect(renderedNull.fullText).toContain('0');
        expect(renderedNull.fullText).toContain('3');
    });

    test('lorebook filter reports no-op when empty, OR behavior when set, 0-valid regex counts, and zero nested parentheses', () => {
        const maxParenDepth = (text) => {
            let depth = 0;
            let maxDepth = 0;
            for (const ch of String(text)) {
                if (ch === '(' || ch === '（') {
                    depth += 1;
                    if (depth > maxDepth) maxDepth = depth;
                } else if (ch === ')' || ch === '）') {
                    depth = Math.max(0, depth - 1);
                }
            }
            return maxDepth;
        };

        const empty = buildOrchLorebookFilterSummary({ bookPattern: '', entryPattern: '' });
        expect(empty.tone).toBe('dormant');
        renderModel(empty);

        const bookOnly = buildOrchLorebookFilterSummary({ bookPattern: '^private$', entryPattern: '' });
        expect(bookOnly.tone).toBe('active');
        const bookOnlyText = renderModel(bookOnly).fullText;
        expect(maxParenDepth(bookOnlyText)).toBeLessThanOrEqual(1);

        const entryOnly = buildOrchLorebookFilterSummary({ bookPattern: '', entryPattern: '^secret_' });
        expect(entryOnly.tone).toBe('active');
        const entryOnlyText = renderModel(entryOnly).fullText;
        expect(maxParenDepth(entryOnlyText)).toBeLessThanOrEqual(1);

        const both = buildOrchLorebookFilterSummary({ bookPattern: '^private$\n^tmp_', entryPattern: '^secret_' });
        expect(both.tone).toBe('active');
        const bothText = renderModel(both).fullText;
        expect(bothText).toContain('2');
        expect(bothText).toContain('1');

        const allInvalid = buildOrchLorebookFilterSummary({
            bookPattern: '[unclosed\n(bad',
            entryPattern: '[broken\n(also_bad',
        });
        expect(allInvalid.tone).toBe('warn');
        expect(allInvalid.warnings?.length).toBe(1);
        const allInvalidRendered = renderModel(allInvalid);
        const bookTok = allInvalidRendered.allParts.find((p) => p.dataset?.bsumFields === 'bookPattern');
        const entryTok = allInvalidRendered.allParts.find((p) => p.dataset?.bsumFields === 'entryPattern');
        expect(bookTok?.textContent).toContain('0');
        expect(bookTok?.textContent).not.toContain('2');
        expect(entryTok?.textContent).toContain('0');
        expect(entryTok?.textContent).not.toContain('2');

        const partialValid = buildOrchLorebookFilterSummary({
            bookPattern: '^valid$\n[invalid',
            entryPattern: '',
        });
        expect(partialValid.tone).toBe('warn');
        const partialBookTok = renderModel(partialValid).allParts.find((p) => p.dataset?.bsumFields === 'bookPattern');
        expect(partialBookTok?.textContent).toContain('1');
        expect(partialBookTok?.textContent).not.toContain('2');

        const bad = buildOrchLorebookFilterSummary({ bookPattern: '[unclosed', entryPattern: '' });
        expect(bad.tone).toBe('warn');
        expect(bad.warnings?.length).toBe(1);
        const badText = renderModel(bad).fullText;
        expect(maxParenDepth(badText)).toBeLessThanOrEqual(1);
    });
});
