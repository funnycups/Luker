/**
 * @jest-environment jsdom
 */
// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    buildSdPrefixTipSummary,
    buildSdSizingSummary,
} from '../public/scripts/extensions/stable-diffusion/behavior-summary-models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETTINGS_HTML_PATH = path.resolve(__dirname, '../public/scripts/extensions/stable-diffusion/settings.html');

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

describe('settings.html DOM structure and backwards compatibility', () => {
    test('contains zero duplicate IDs, preserves all legacy IDs, exposes new sizing controls, and collapses legacy triggers', () => {
        const html = fs.readFileSync(SETTINGS_HTML_PATH, 'utf8');
        const container = document.createElement('div');
        container.innerHTML = html;

        // Zero duplicate element IDs across the entire template (eliminates duplicate sdcpp block)
        const idCounts = new Map();
        for (const el of container.querySelectorAll('[id]')) {
            const id = el.getAttribute('id');
            idCounts.set(id, (idCounts.get(id) || 0) + 1);
        }
        const duplicates = [...idCounts.entries()].filter(([, count]) => count > 1);
        expect(duplicates).toEqual([]);
        expect(idCounts.get('sd_sdcpp_url')).toBe(1);

        // New orthogonal sizing controls and anchors exist
        for (const id of [
            'sd_sizing_section',
            'sd_size_preset',
            'sd_resolution_tier',
            'sd_fixed_square_size',
            'sd_default_aspect_ratio',
            'sd_custom_dimensions_block',
            'sd_sizing_summary_anchor',
            'sd_prefix_tip_anchor',
            'sd_legacy_triggers_drawer',
            'sd_steps_block',
            'sd_scale_block',
            'sd_seed_block',
            'sd_negative_prompt_block',
            'sd_character_negative_prompt_block',
        ]) {
            expect(container.querySelector(`#${id}`)).not.toBeNull();
        }

        // All legacy DOM IDs remain mounted for SillyTavern compatibility
        for (const legacyId of [
            'sd_resolution',
            'sd_width',
            'sd_width_value',
            'sd_height',
            'sd_height_value',
            'sd_swap_dimensions',
            'sd_refine_mode',
            'sd_function_tool',
            'sd_interactive_mode',
            'sd_multimodal_captioning',
            'sd_free_extend',
            'sd_snap',
            'sd_minimal_prompt_processing',
            'sd_wand_visible',
            'sd_command_visible',
            'sd_interactive_visible',
            'sd_tool_visible',
            'sd_minimax_endpoint_row',
            'sd_minimax_endpoint',
            'sd_custom_url',
        ]) {
            expect(container.querySelector(`#${legacyId}`)).not.toBeNull();
        }

        // Legacy triggers drawer is collapsed by default and houses the 7 legacy switches + visibility controls
        const legacyDrawer = container.querySelector('#sd_legacy_triggers_drawer');
        expect(legacyDrawer.tagName).toBe('DETAILS');
        expect(legacyDrawer.hasAttribute('open')).toBe(false);
        expect(legacyDrawer.querySelector('#sd_refine_mode')).not.toBeNull();
        expect(legacyDrawer.querySelector('#sd_function_tool')).not.toBeNull();
        expect(legacyDrawer.querySelector('#sd_wand_visible')).not.toBeNull();

        // Modern sizing section appears before collapsed legacy drawer in DOM order
        const sizingSection = container.querySelector('#sd_sizing_section');
        expect(Boolean(sizingSection.compareDocumentPosition(legacyDrawer) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    });
});
