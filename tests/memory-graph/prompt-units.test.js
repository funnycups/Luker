// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, test } from '@jest/globals';
import { renderExtractionTemplate, resolveExtractionTemplate } from '../../public/scripts/extensions/memory-graph/prompt-units.js';
import { EDGES_BLOCK_HEADING, NODES_BLOCK_HEADING, buildExtractionEdgesBlock, buildExtractionNodesBlock } from '../../public/scripts/extensions/memory-graph/extraction-schedule.js';
import { installBrowserModuleContext } from '../util/browser-module-context.js';
import * as advancedSettings from '../../public/scripts/extensions/memory-graph/advanced-settings.js';
import { CONFIG_FIELDS } from '../../public/scripts/extensions/memory-graph/settings-fields.js';

describe('prompt-units', () => {
    describe('renderExtractionTemplate', () => {
        test('fills each marker with its block and leaves the rest untouched', () => {
            const out = renderExtractionTemplate('A\n{{nodes}}\nB\n{{edges}}\nC', {
                nodesBlock: 'NODES',
                edgesBlock: 'EDGES',
            });
            expect(out).toBe('A\nNODES\nB\nEDGES\nC');
        });

        test('an empty block leaves nothing behind, not an empty heading', () => {
            expect(renderExtractionTemplate('A\n{{nodes}}\nB\n{{edges}}\nC', {
                nodesBlock: '',
                edgesBlock: 'EDGES',
            })).toBe('A\n\nB\nEDGES\nC');
        });

        test('a marker the template does not carry inserts nothing', () => {
            const out = renderExtractionTemplate('A\n{{nodes}}\nC', { nodesBlock: 'NODES', edgesBlock: 'EDGES' });
            expect(out).toBe('A\nNODES\nC');
            expect(out).not.toContain('EDGES');
        });
    });

    describe('buildExtractionNodesBlock', () => {
        const schema = [
            { id: 'event', extractionInstructions: 'EVENT_RULES' },
            { id: 'thread', extractionInstructions: 'THREAD_RULES' },
            { id: 'quiet', extractionInstructions: '' },
        ];

        test('carries the heading and one sub-block per active type that has rules', () => {
            const out = buildExtractionNodesBlock(schema, new Set(['event', 'thread', 'quiet']));
            expect(out).toContain(NODES_BLOCK_HEADING);
            expect(out).toContain('EVENT_RULES');
            expect(out).toContain('THREAD_RULES');
            expect(out.indexOf('EVENT_RULES')).toBeLessThan(out.indexOf('THREAD_RULES'));
        });

        test('skips a type that is not active', () => {
            const out = buildExtractionNodesBlock(schema, new Set(['event']));
            expect(out).toContain('EVENT_RULES');
            expect(out).not.toContain('THREAD_RULES');
        });

        test('returns an empty string when no active type carries rules', () => {
            expect(buildExtractionNodesBlock(schema, new Set(['quiet']))).toBe('');
            expect(buildExtractionNodesBlock(schema, new Set())).toBe('');
        });
    });

    describe('buildExtractionEdgesBlock', () => {
        test('carries the heading and the rules', () => {
            const out = buildExtractionEdgesBlock('EDGE_RULES');
            expect(out).toContain(EDGES_BLOCK_HEADING);
            expect(out).toContain('EDGE_RULES');
        });

        test('returns an empty string when the rules are empty', () => {
            expect(buildExtractionEdgesBlock('')).toBe('');
            expect(buildExtractionEdgesBlock('   ')).toBe('');
        });
    });

    describe('resolveExtractionTemplate', () => {
        test('reads the template and the edge rules from their own slots', () => {
            expect(resolveExtractionTemplate({
                extractTemplate: 'TEMPLATE',
                extractEdgeRules: 'EDGES',
            })).toEqual({ template: 'TEMPLATE', edgeRules: 'EDGES' });
        });

        test('rejects missing stored prompts', () => {
            expect(() => resolveExtractionTemplate({})).toThrow();
        });
    });
});

describe('prompt-settings', () => {
    const {
        ADVANCED_SETTING_DEFAULTS,
        normalizeAdvancedSettings,
        migrateAdvancedPromptSettings,
    } = advancedSettings;

    const promptFields = Object.values(CONFIG_FIELDS).filter(field => field.kind === 'text');

    describe('stored advanced prompts', () => {
        test('initializes built-in prompt values instead of empty overrides', () => {
            const settings = normalizeAdvancedSettings({});
            for (const field of promptFields) {
                expect(settings[field.key]).toBe(field.defaultValue);
                expect(ADVANCED_SETTING_DEFAULTS[field.key]).toBe(field.defaultValue);
            }
        });

        test('preserves exact custom text through normalization', () => {
            const custom = '  Describe visible details.\n\n';
            const settings = normalizeAdvancedSettings({ extractEdgeRules: custom });
            expect(settings.extractEdgeRules).toBe(custom);
        });

        test('keeps intentionally cleared current prompts empty', () => {
            const settings = normalizeAdvancedSettings({ recallRouteSystemPrompt: '' });
            expect(settings.recallRouteSystemPrompt).toBe('');
        });

        test('migrates old blank prompts once without replacing custom text', () => {
            expect(typeof migrateAdvancedPromptSettings).toBe('function');
            const settings = { extractTemplate: ' \n', extractEdgeRules: '  User rules.\n' };
            expect(migrateAdvancedPromptSettings(settings)).toBe(true);
            expect(settings.extractTemplate).toBe(CONFIG_FIELDS['settings.extractTemplate'].defaultValue);
            expect(settings.extractEdgeRules).toBe('  User rules.\n');
            settings.extractTemplate = '';
            expect(migrateAdvancedPromptSettings(settings)).toBe(false);
            expect(settings.extractTemplate).toBe('');
        });

        test('migrates only existing prompt overrides in a sparse character scope', () => {
            expect(typeof migrateAdvancedPromptSettings).toBe('function');
            const override = { extractEdgeRules: '', recallQueryMessages: 4 };
            migrateAdvancedPromptSettings(override, { sparse: true });
            expect(override.extractEdgeRules).toBe(CONFIG_FIELDS['settings.extractEdgeRules'].defaultValue);
            expect(override).not.toHaveProperty('extractTemplate');
            expect(override.recallQueryMessages).toBe(4);
        });

        test('rejects a cleared extraction template at execution', () => {
            expect(() => resolveExtractionTemplate({ extractTemplate: '', extractEdgeRules: 'Rules' })).toThrow();
        });

        test('rejects cleared edge instructions at execution', () => {
            expect(() => resolveExtractionTemplate({ extractTemplate: '{{nodes}} {{edges}}', extractEdgeRules: '' })).toThrow();
        });

        test('internal defaults module owns defaultSettings matching advanced defaults', async () => {
            const env = installBrowserModuleContext({
                constants: {
                    promptRoles: { SYSTEM: 0, USER: 1, ASSISTANT: 2 },
                    wiPosition: { before: 0, after: 1, ANTop: 2, ANBottom: 3, EMTop: 4, EMBottom: 5, atDepth: 6 },
                },
                worldInfoEntry: { template: { position: 0, depth: 4, role: 0 } },
            });
            try {
                const defaults = await import('../../public/scripts/extensions/memory-graph/defaults.js');
                expect(defaults.defaultSettings.nodeTypeSchema).toBe(defaults.defaultNodeTypeSchema);
                for (const [key, value] of Object.entries(ADVANCED_SETTING_DEFAULTS)) {
                    expect(defaults.defaultSettings[key]).toBe(value);
                }
            } finally {
                env.restore();
            }
        });
    });
});
