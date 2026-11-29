import { describe, test, expect } from '@jest/globals';

import {
    renderExtractionTemplate,
    resolveExtractionTemplate,
} from '../../public/scripts/extensions/memory-graph/prompt-units.js';
import {
    DEFAULT_EXTRACT_EDGE_RULES,
    DEFAULT_EXTRACT_TEMPLATE,
    DEFAULT_PER_TYPE_INSTRUCTIONS,
} from '../../public/scripts/extensions/memory-graph/default-prompts.js';
import {
    buildExtractionEdgesBlock,
    buildExtractionNodesBlock,
    EDGES_BLOCK_HEADING,
    NODES_BLOCK_HEADING,
} from '../../public/scripts/extensions/memory-graph/extraction-schedule.js';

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

    test('ignores the retired unit slots', () => {
        const units = resolveExtractionTemplate({
            extractTemplate: DEFAULT_EXTRACT_TEMPLATE,
            extractEdgeRules: DEFAULT_EXTRACT_EDGE_RULES,
            extractMainPrompt: 'OLD_MAIN',
            extractEventSummaryRules: 'OLD_EVENT',
            extractThoughtSkeleton: 'OLD_THOUGHT',
        });
        expect(units.template).toBe(DEFAULT_EXTRACT_TEMPLATE);
        expect(units.edgeRules).toBe(DEFAULT_EXTRACT_EDGE_RULES);
    });
});

describe('DEFAULT_EXTRACT_TEMPLATE fenced block structure', () => {
    test('keeps {{nodes}} and {{edges}} outside any fenced code block and avoids nested fences inside <thought>', () => {
        expect(DEFAULT_EXTRACT_TEMPLATE).toContain('{{nodes}}');
        expect(DEFAULT_EXTRACT_TEMPLATE).toContain('{{edges}}');

        const lines = DEFAULT_EXTRACT_TEMPLATE.split('\n');
        let inFence = false;
        let thoughtFenceCount = 0;
        let insideThoughtTag = false;
        let nestedFencesInsideThought = 0;
        const markerFenceStates = [];

        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('```')) {
                if (insideThoughtTag) {
                    nestedFencesInsideThought += 1;
                }
                inFence = !inFence;
                continue;
            }
            if (trimmed === '<thought>' && inFence) {
                thoughtFenceCount += 1;
                insideThoughtTag = true;
            }
            if (trimmed.includes('{{nodes}}') || trimmed.includes('{{edges}}')) {
                markerFenceStates.push({ marker: trimmed, inFence });
            }
            if (trimmed === '</thought>') {
                insideThoughtTag = false;
            }
        }

        expect(markerFenceStates).toEqual([
            { marker: '{{nodes}}', inFence: false },
            { marker: '{{edges}}', inFence: false },
        ]);
        expect(inFence).toBe(false);
        expect(thoughtFenceCount).toBe(1);
        expect(nestedFencesInsideThought).toBe(0);
    });

    test('renders with real node and edge blocks to yield balanced fences and an intact <thought> block', () => {
        const schema = [
            { id: 'event', extractionInstructions: DEFAULT_PER_TYPE_INSTRUCTIONS.event },
            { id: 'character_sheet', extractionInstructions: DEFAULT_PER_TYPE_INSTRUCTIONS.character_sheet },
            { id: 'location_state', extractionInstructions: DEFAULT_PER_TYPE_INSTRUCTIONS.location_state },
            { id: 'thread', extractionInstructions: DEFAULT_PER_TYPE_INSTRUCTIONS.thread },
        ];
        const nodesBlock = buildExtractionNodesBlock(schema, new Set(['event', 'character_sheet', 'location_state', 'thread']));
        const edgesBlock = buildExtractionEdgesBlock(DEFAULT_EXTRACT_EDGE_RULES);
        const rendered = renderExtractionTemplate(DEFAULT_EXTRACT_TEMPLATE, { nodesBlock, edgesBlock });

        const lines = rendered.split('\n');
        const fenceLineIndices = [];
        let thoughtStartIdx = -1;
        let thoughtEndIdx = -1;

        lines.forEach((line, idx) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('```')) {
                fenceLineIndices.push(idx);
            }
            if (trimmed === '<thought>' && thoughtStartIdx === -1) {
                thoughtStartIdx = idx;
            }
            if (trimmed === '</thought>') {
                thoughtEndIdx = idx;
            }
        });

        expect(fenceLineIndices.length % 2).toBe(0);
        expect(thoughtStartIdx).toBeGreaterThan(-1);
        expect(thoughtEndIdx).toBeGreaterThan(thoughtStartIdx);

        const fencesInsideThought = fenceLineIndices.filter(idx => idx > thoughtStartIdx && idx < thoughtEndIdx);
        expect(fencesInsideThought).toEqual([]);
        expect(rendered.indexOf(NODES_BLOCK_HEADING)).toBeLessThan(rendered.indexOf('\n<thought>\n'));
        expect(rendered.indexOf(EDGES_BLOCK_HEADING)).toBeLessThan(rendered.indexOf('\n<thought>\n'));
    });
});
