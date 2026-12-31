import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, jest, test } from '@jest/globals';
import AdmZip from 'adm-zip';
import archiver from 'archiver';

import { ByafParser } from '../src/byaf.js';
import { getArrayBufferSlice } from '../src/util.js';

// The parser reads the default avatar from a repo-root-relative path
const repoRoot = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const originalCwd = process.cwd();
beforeAll(() => process.chdir(repoRoot));
afterAll(() => process.chdir(originalCwd));

/**
 * Builds a minimal valid BYAF archive in memory.
 * @returns {Promise<Buffer>} Zipped BYAF bytes
 */
function buildByafArchive() {
    return new Promise((resolve, reject) => {
        const archive = archiver('zip', { zlib: { level: 9 } });
        const chunks = [];
        archive.on('data', chunk => chunks.push(chunk));
        archive.on('error', reject);
        archive.on('end', () => resolve(Buffer.concat(chunks)));

        archive.append(JSON.stringify({
            characters: ['characters/character.json'],
            scenarios: ['scenarios/scenario.json'],
        }), { name: 'manifest.json' });
        archive.append(JSON.stringify({
            name: 'Byaf Test Character',
            persona: 'A test persona.',
            images: [{ path: 'images/icon.png', label: '' }],
        }), { name: 'characters/character.json' });
        const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        archive.append(pngPixel, { name: 'characters/images/icon.png' });
        archive.append(JSON.stringify({
            name: 'Test Scenario',
            messages: [],
        }), { name: 'scenarios/scenario.json' });
        archive.finalize();
    });
}

describe('BYAF import buffer handling', () => {
    /** @type {Buffer} */
    let zipBuffer;
    /** @type {Buffer} */
    let pooledView;

    beforeAll(async () => {
        zipBuffer = await buildByafArchive();
        // Simulate Node's buffer pooling: the archive bytes sit at an offset inside
        // a larger backing buffer surrounded by unrelated bytes.
        const backing = Buffer.alloc(zipBuffer.length + 8192, 0xFF);
        zipBuffer.copy(backing, 4096);
        pooledView = backing.subarray(4096, 4096 + zipBuffer.length);
    });

    test('parses a real BYAF archive from an exact ArrayBuffer slice of a pooled view', async () => {
        const exact = getArrayBufferSlice(pooledView);
        expect(exact.byteLength).toBe(zipBuffer.length);

        const parser = new ByafParser(exact);
        const result = await parser.parse();
        expect(result.card?.data?.name).toBe('Byaf Test Character');
    });

    test('the raw oversized backing buffer is not parseable, which is why callers must slice', async () => {
        const parser = new ByafParser(pooledView.buffer);
        await expect(parser.parse()).rejects.toThrow();
    });

    test('rejects oversized manifest.json bombs and skips zero-filled fake images', async () => {
        const bombZip = new AdmZip();
        bombZip.addFile('manifest.json', Buffer.alloc(65 * 1024 * 1024, 0));
        await expect(new ByafParser(bombZip.toBuffer()).parse())
            .rejects.toMatchObject({ code: 'ZIP_ENTRY_TOO_LARGE', statusCode: 413 });

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const fakeImgZip = new AdmZip();
            fakeImgZip.addFile('manifest.json', Buffer.from(JSON.stringify({
                characters: ['characters/character.json'],
                scenarios: ['scenarios/scenario.json'],
            }), 'utf8'));
            fakeImgZip.addFile('characters/character.json', Buffer.from(JSON.stringify({
                name: 'Safe Fallback',
                persona: 'Persona',
                images: [{ path: 'images/bomb.png', label: '' }],
            }), 'utf8'));
            fakeImgZip.addFile('characters/images/bomb.png', Buffer.alloc(8 * 1024 * 1024, 0));
            fakeImgZip.addFile('scenarios/scenario.json', Buffer.from(JSON.stringify({
                name: 'S1',
                messages: [],
            }), 'utf8'));

            const parsed = await new ByafParser(fakeImgZip.toBuffer()).parse();
            expect(parsed.card?.data?.name).toBe('Safe Fallback');
            expect(parsed.images).toHaveLength(1);
            expect(parsed.images[0].filename).toBe('');
        } finally {
            warnSpy.mockRestore();
        }
    });
});
