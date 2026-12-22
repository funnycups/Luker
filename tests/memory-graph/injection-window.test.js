/**
 * Behavior tests confirming `collectAlwaysInjectNodes` enforces `seqCutoffFrom`
 * (recency horizon) and `collectRootCandidates` retains freshly updated
 * latestOnly entity nodes.
 */

import { describe, test, expect, beforeAll } from '@jest/globals';
import './_mocks/main-module-stack.js';

function makeNode({ id, seqTo, type = 'event', level = 'semantic', archived = false }) {
    return {
        id,
        type,
        level,
        seqTo,
        archived,
        title: id,
        fields: {},
        parentId: '',
        childrenIds: [],
        semanticRollup: false,
        semanticDepth: 0,
    };
}

describe('collectAlwaysInjectNodes and collectRootCandidates', () => {
    let collectAlwaysInjectNodes;
    let collectRootCandidates;

    beforeAll(async () => {
        const mainMod = await import('../../public/scripts/extensions/memory-graph/main.js');
        collectAlwaysInjectNodes = mainMod.collectAlwaysInjectNodes;
        collectRootCandidates = mainMod.collectRootCandidates;
    });

    test('enforces seqCutoffFrom (persistentInjectionMaxSeqDistance horizon)', () => {
        const store = {
            nodes: {
                evt_old: makeNode({ id: 'evt_old', seqTo: 1 }),
                evt_recent: makeNode({ id: 'evt_recent', seqTo: 14 }),
            },
            edges: [],
            appliedSeqTo: 15,
            loggedSeqTo: 0,
        };
        const settings = {
            nodeTypeSchema: [
                {
                    id: 'event',
                    tableName: 'event_table',
                    alwaysInject: true,
                    latestOnly: false,
                    compression: { mode: 'none' },
                },
            ],
        };

        const out = collectAlwaysInjectNodes(store, settings, null, { seqCutoffFrom: 10 });
        expect(out.map((n) => n.id)).toEqual(['evt_recent']);
    });

    test('collectRootCandidates retains freshly updated character_sheet nodes', () => {
        const store = {
            nodes: {
                char_alice: makeNode({ id: 'char_alice', type: 'character_sheet', seqTo: 15 }),
                evt_old: makeNode({ id: 'evt_old', type: 'event', seqTo: 1 }),
            },
            edges: [],
            appliedSeqTo: 15,
            loggedSeqTo: 0,
        };
        const settings = {
            nodeTypeSchema: [
                { id: 'character_sheet', tableName: 'character_table', alwaysInject: false, latestOnly: true, compression: { mode: 'none' } },
                { id: 'event', tableName: 'event_table', alwaysInject: true, latestOnly: false, compression: { mode: 'none' } },
            ],
        };

        const out = collectRootCandidates(store, settings, { fullText: '' }, []);
        expect(out.map((n) => n.id)).toContain('char_alice');
    });
});
