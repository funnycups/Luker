import { afterAll, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { read } from '../src/character-card-parser.js';
import { diskCache, readCharacterData } from '../src/characters/cache.js';
import { writeCharacterCard } from '../src/characters/service.js';
import { initStorage } from '../src/storage/index.js';

const seedPath = fileURLToPath(new URL('../default/content/default_Seraphina.png', import.meta.url));

describe('character card cache storage identity', () => {
    afterAll(() => {
        diskCache.dispose();
    });

    test('caches the preferred PNG payload rather than the pre-write string', async () => {
        const previousDataRoot = globalThis.DATA_ROOT;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-character-cache-'));
        const characters = path.join(root, 'characters');
        fs.mkdirSync(characters, { recursive: true });
        globalThis.DATA_ROOT = root;
        const inputPath = path.join(characters, 'Input.png');
        fs.copyFileSync(seedPath, inputPath);
        const raw = JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'Cache Identity',
                description: 'kept',
                extensions: { example: { enabled: true } },
            },
        });
        const owner = {
            handle: 'cache-test',
            directories: { characters },
        };

        await initStorage({ directoriesByHandle: () => ({ characters }) });
        try {
            const written = await writeCharacterCard(owner, {
                inputFile: inputPath,
                data: raw,
                outputFile: 'CacheIdentity',
            });
            const outputPath = path.join(characters, 'CacheIdentity.png');
            expect(written).toMatchObject({
                outputFileName: 'CacheIdentity.png',
                outputImagePath: outputPath,
            });
            expect(typeof written.version).toBe('string');
            expect(written.version.length).toBeGreaterThan(0);

            const preferred = read(fs.readFileSync(outputPath));
            const warm = await readCharacterData(outputPath);
            expect(warm).toBe(preferred);
            expect(warm).not.toBe(raw);
        } finally {
            diskCache.dispose();
            globalThis.DATA_ROOT = previousDataRoot;
            fs.rmSync(root, { recursive: true, force: true });
        }
    });
});
