import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeEndpointHarness } from '../../storage/harness/endpoint-harness.js';
import { getStorageEngine } from '../../../src/storage/index.js';
import { write as writeCardChunk } from '../../../src/character-card-parser.js';
import {
    getCachedCharacterResourceView,
    readCharacterData,
    rememberCharacterResourceView,
} from '../../../src/characters/cache.js';
import { buildCharacterSourceView } from '../../../src/character-resource-view.js';
import { createSkillRepository } from '../../../src/skills/repository.js';
import { createMemoryIndex } from '../../../src/skills/memory-index.js';
import { setSkillMemoryIndexInvalidator } from '../../../src/skills/index-invalidation.js';
import { runSyncCycle } from '../../../src/sync/pipeline/cycle.js';
import { runAfterReconcile, runBeforeSnapshot } from '../../../src/sync/pipeline/sync-hooks.js';
import { DirectoryBackend } from '../_lib/directory-backend.js';
import { BACKEND_ID, makeDevice, makeRemote } from '../_lib/devices.js';

const SEED_PNG = fileURLToPath(new URL('../../../default/content/default_Seraphina.png', import.meta.url));
const SEED_BUFFER = fs.readFileSync(SEED_PNG);

function buildCardPngBuffer(name, description) {
    return writeCardChunk(SEED_BUFFER, JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name,
            description,
            personality: '',
            scenario: '',
            first_mes: 'Hello',
            mes_example: '',
        },
    }));
}

describe('character cache and skill memory index invalidation across sync', () => {
    let harness;
    let remote;
    let owner;
    let previousSkillInvalidator;

    const syncCtx = (categories = ['characters', 'skills']) => ({
        userRoot: harness.dirs.root,
        handle: harness.handle,
        directories: harness.dirs,
        backendId: BACKEND_ID,
        categories,
        engine: getStorageEngine(),
        backend: new DirectoryBackend({ id: BACKEND_ID, remoteDir: remote.remoteDir, userRoot: harness.dirs.root }),
        beforeSnapshot: () => runBeforeSnapshot(owner),
        onLiveApplied: report => runAfterReconcile(owner, report),
    });

    beforeEach(async () => {
        remote = await makeRemote();
        harness = await makeEndpointHarness({ mode: 'fs', mount: () => {} });
        owner = { handle: harness.handle, userRoot: harness.dirs.root, directories: harness.dirs };
        previousSkillInvalidator = setSkillMemoryIndexInvalidator(null);
    });

    afterEach(async () => {
        setSkillMemoryIndexInvalidator(previousSkillInvalidator ?? null);
        await harness.cleanup();
        remote.cleanup();
    });

    test('reconciled character updates and deletions invalidate character resource views and card caches', async () => {
        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['characters'] });
        try {
            const initialPng = buildCardPngBuffer('Alice', 'Initial description');
            peer.write('characters/Alice.png', initialPng);
            await runSyncCycle(peer.ctx);
            await runSyncCycle(syncCtx(['characters']));

            const cardPath = path.join(harness.dirs.characters, 'Alice.png');
            const initialRaw = await readCharacterData(cardPath);
            const initialCard = JSON.parse(initialRaw);
            expect(initialCard?.data?.description).toBe('Initial description');
            rememberCharacterResourceView(harness.handle, 'Alice.png', {
                raw: initialRaw,
                view: buildCharacterSourceView({ raw: initialRaw, account: harness.handle, avatar: 'Alice.png' }),
                fieldRepresentations: new Map(),
                fieldsDirectoryRepresentation: null,
            });
            expect(getCachedCharacterResourceView(harness.handle, 'Alice.png')).toBeDefined();

            const updatedPng = buildCardPngBuffer('Alice', 'Updated via sync');
            peer.write('characters/Alice.png', updatedPng);
            await runSyncCycle(peer.ctx);
            await runSyncCycle(syncCtx(['characters']));

            expect(getCachedCharacterResourceView(harness.handle, 'Alice.png')).toBeUndefined();
            const refreshedCard = JSON.parse(await readCharacterData(cardPath));
            expect(refreshedCard?.data?.description).toBe('Updated via sync');
        } finally {
            peer.cleanup();
        }
    });

    test('reconciled skill updates and deletions invalidate skill memory index', async () => {
        const repo = createSkillRepository(harness.dirs.root);
        const memoryIndex = createMemoryIndex(repo);
        let pendingRebuild = Promise.resolve();
        setSkillMemoryIndexInvalidator((handle) => {
            if (handle === harness.handle) {
                pendingRebuild = memoryIndex.invalidate();
            }
        });
        await memoryIndex.rebuild();
        expect(memoryIndex.getVisible({})).toEqual([]);

        const peer = makeDevice({ remoteDir: remote.remoteDir, categories: ['skills'] });
        try {
            peer.write(
                'skills/global/synced-guide/SKILL.md',
                '---\nname: synced-guide\ndescription: Synced skill guide\n---\nGuide body.\n',
            );
            await runSyncCycle(peer.ctx);
            await runSyncCycle(syncCtx(['skills']));
            await pendingRebuild;

            expect(memoryIndex.getVisible({}).map(entry => entry.name)).toEqual(['synced-guide']);

            peer.remove('skills/global/synced-guide/SKILL.md');
            await runSyncCycle(peer.ctx);
            await runSyncCycle(syncCtx(['skills']));
            await pendingRebuild;

            expect(memoryIndex.getVisible({})).toEqual([]);
        } finally {
            peer.cleanup();
        }
    });
});
