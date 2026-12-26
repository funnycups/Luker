// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    buildSdPrefixTipSummary,
    buildSdSizingSummary,
} from '../public/scripts/extensions/stable-diffusion/behavior-summary-models.js';

function flattenModelText(model) {
    const rowText = (model.rows || []).map(row => {
        return row.template.replace(/\$\{([^{}]+)\}/g, (_, key) => row.tokens?.[key]?.text ?? '');
    }).join('\n');
    const warnText = (model.warnings || []).map(warn => {
        return warn.template.replace(/\$\{([^{}]+)\}/g, (_, key) => warn.tokens?.[key]?.text ?? '');
    }).join('\n');
    return `${rowText}\n${warnText}`.trim();
}

describe('buildSdSizingSummary', () => {
    test('renders standard 1 MP pixel budget with concrete SDXL ratio previews', () => {
        const model = buildSdSizingSummary({
            sdSettings: { source: 'comfy', size_preset: '1mp', default_aspect_ratio: '2:3', width: 832, height: 1216 },
        });
        expect(model.tone).toBe('active');
        expect(model.warnings).toHaveLength(0);
        const text = flattenModelText(model);
        expect(text).toContain('1 MP');
        expect(text).toContain('2:3');
        expect(text).toContain('1024×1024');
        expect(text).toContain('832×1216');
        expect(text).toContain('1344×768');
    });

    test('renders custom 1920x1088 pixel budget with explicit 2.09 MP readout and zero drift', () => {
        const model = buildSdSizingSummary({
            sdSettings: { source: 'auto', width: 1920, height: 1088 },
        });
        const text = flattenModelText(model);
        expect(text).toContain('1920×1088');
        expect(text).toContain('2.09 MP');
        expect(text).toContain('1472×1472');
    });

    test('emits active constraint warnings for NovelAI Anlas Guard, BFL/FAL 1440 cap, and Z.AI CogView cap', () => {
        const naiModel = buildSdSizingSummary({
            sdSettings: { source: 'novel', model: 'nai-diffusion-4-5-full', size_preset: '2mp', default_aspect_ratio: '2:3', width: 1152, height: 1728, novel_anlas_guard: true },
        });
        expect(naiModel.tone).toBe('warn');
        expect(naiModel.warnings.length).toBeGreaterThan(0);
        expect(flattenModelText(naiModel)).toMatch(/Anlas Guard|1 MP/i);

        const falModel = buildSdSizingSummary({
            sdSettings: { source: 'falai', model: 'flux/dev', size_preset: '2mp', default_aspect_ratio: '2:3', width: 960, height: 1408 },
        });
        expect(falModel.tone).toBe('warn');
        expect(flattenModelText(falModel)).toContain('1440');

        const cogModel = buildSdSizingSummary({
            sdSettings: { source: 'zai', model: 'cogview-4-250304', width: 2048, height: 2048 },
        });
        expect(cogModel.tone).toBe('warn');
        expect(flattenModelText(cogModel)).toMatch(/2\.1 MP|CogView/i);

        const cogVideoModel = buildSdSizingSummary({
            sdSettings: { source: 'zai', model: 'cogvideox-3', size_preset: '2mp', default_aspect_ratio: '16:9', width: 1920, height: 1080 },
        });
        expect(cogVideoModel.tone).toBe('active');
        expect(cogVideoModel.rows.some(row => row.role === 'Matching')).toBe(true);
        expect(flattenModelText(cogVideoModel)).toContain('1920×1080');
        expect(flattenModelText(cogVideoModel)).toMatch(/CogVideoX|discrete/i);
    });

    test('renders resolution_tier, aspect_only, fixed_square_sizes, and model_controlled summaries accurately', () => {
        const g3 = buildSdSizingSummary({
            sdSettings: { source: 'google', model: 'gemini-3-pro-image', resolution_tier: '2K', default_aspect_ratio: '16:9' },
        });
        expect(g3.tone).toBe('active');
        expect(flattenModelText(g3)).toContain('2K');
        expect(flattenModelText(g3)).toContain('16:9');

        const minimax = buildSdSizingSummary({
            sdSettings: { source: 'minimax', model: 'image-01', default_aspect_ratio: '3:4' },
        });
        expect(minimax.tone).toBe('active');
        expect(flattenModelText(minimax)).toContain('3:4');

        const dalle2 = buildSdSizingSummary({
            sdSettings: { source: 'openai', model: 'dall-e-2', width: 512, height: 512 },
        });
        expect(flattenModelText(dalle2)).toContain('512×512');

        const hf = buildSdSizingSummary({
            sdSettings: { source: 'huggingface', model: '' },
        });
        expect(hf.tone).toBe('dormant');
    });
});

describe('buildSdPrefixTipSummary', () => {
    test('returns advisory warning on natural-language backend for any non-empty prefix without keyword heuristics', () => {
        const model = buildSdPrefixTipSummary({
            promptPrefix: 'studio lighting, film grain',
            promptStyleKind: 'natural',
        });
        expect(model.tone).toBe('warn');
        expect(model.rows.length).toBeGreaterThan(0);
        expect(flattenModelText(model)).toMatch(/natural-language|prepended/i);
    });

    test('returns calm active summary on tag_or_mixed backend and dormant summary when empty', () => {
        const tagModel = buildSdPrefixTipSummary({
            promptPrefix: 'masterpiece,',
            promptStyleKind: 'tag_or_mixed',
        });
        expect(tagModel.tone).toBe('active');
        expect(tagModel.warnings).toHaveLength(0);

        const emptyModel = buildSdPrefixTipSummary({
            promptPrefix: '   ',
            promptStyleKind: 'natural',
        });
        expect(emptyModel.tone).toBe('dormant');
    });
});
