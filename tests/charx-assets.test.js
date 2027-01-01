import { afterEach, beforeEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { CharXParser, persistCharXAssets } from '../src/charx';
import { importFromCharX } from '../src/characters/importers.js';

describe('persistCharXAssets', () => {
    let tmpDir;
    let directories;

    const asset = (storageCategory, baseName) => ({ zipPath: `assets/${baseName}.png`, storageCategory, baseName, ext: 'png', name: baseName });
    const buffers = (assets) => new Map(assets.map(x => [x.zipPath, Buffer.from('new')]));
    const listFiles = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(x => x.isFile()).map(x => x.name).sort();

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-charx-'));
        directories = { characters: path.join(tmpDir, 'characters'), userImages: path.join(tmpDir, 'user', 'images') };
        fs.mkdirSync(directories.characters, { recursive: true });
        fs.mkdirSync(directories.userImages, { recursive: true });
        fs.writeFileSync(path.join(directories.characters, 'seraphina.png'), 'card');
        jest.spyOn(console, 'warn').mockImplementation(() => { });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('stores assets in folders named after the character', () => {
        const assets = [asset('sprite', 'joy'), asset('background', 'forest'), asset('misc', 'map')];

        const summary = persistCharXAssets(assets, buffers(assets), directories, 'Alice');

        expect(summary).toEqual({ sprites: 1, backgrounds: 1, misc: 1 });
        expect(fs.existsSync(path.join(directories.characters, 'Alice', 'joy.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.characters, 'Alice', 'backgrounds', 'forest.png'))).toBe(true);
        expect(fs.existsSync(path.join(directories.userImages, 'Alice', 'map.png'))).toBe(true);
        expect(fs.readFileSync(path.join(directories.characters, 'seraphina.png'), 'utf8')).toBe('card');
    });

    test.each(['', '.', '..', 'a/b', '../a', undefined, null])('stores nothing when the character name is %p', (name) => {
        const assets = [asset('sprite', 'joy'), asset('background', 'forest'), asset('misc', 'map')];

        const summary = persistCharXAssets(assets, buffers(assets), directories, name);

        expect(summary).toEqual({ sprites: 0, backgrounds: 0, misc: 0 });
        expect(listFiles(tmpDir)).toEqual(['seraphina.png']);
        expect(fs.readFileSync(path.join(directories.characters, 'seraphina.png'), 'utf8')).toBe('card');
    });

    test('keeps every asset when different names are stored under the same one', async () => {
        const assets = [
            ...['开心1', '生气1', '难过1', 'joy!', 'joy?', 'joy-1'].map(name => ({ type: 'emotion', name })),
            ...['教室1', '海边1'].map(name => ({ type: 'background', name })),
            { type: 'x-map', name: 'map' },
            { type: 'x-map', name: 'map', ext: 'webp' },
            // Lists the file of joy! again.
            { type: 'expression', name: 'joy!', uri: 'embeded://assets/3.png' },
        ].map((x, i) => ({ ext: 'png', uri: `embeded://assets/${i}.png`, ...x }));
        const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        const zip = new AdmZip();
        zip.addFile('card.json', Buffer.from(JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Alice', assets } })));
        assets.forEach((_, i) => zip.addFile(`assets/${i}.png`, pngPixel));

        const parsed = await new CharXParser(zip.toBuffer()).parse();
        persistCharXAssets(parsed.auxiliaryAssets, parsed.extractedBuffers, directories, 'Alice');

        const folder = path.join(directories.characters, 'Alice');
        expect(listFiles(folder)).toEqual([
            ...['1.png', '1-1.png', '1-2.png', 'joy.png', 'joy-1.png', 'joy-2.png'],
            ...['1.png', '1_1.png'],
        ].sort());
        expect(listFiles(directories.userImages)).toEqual(['map.png', 'map.webp']);
    });

    test('CharXParser streams auxiliary assets to disk without holding them in memory, skips zero-filled fakes, and rejects oversized card.json', async () => {
        const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        const card = {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'Alice',
                assets: [
                    { type: 'icon', name: 'main', ext: 'png', uri: 'embeded://assets/icon.png' },
                    { type: 'emotion', name: 'happy', ext: 'png', uri: 'embeded://assets/happy.png' },
                    { type: 'emotion', name: 'fake-bomb', ext: 'png', uri: 'embeded://assets/fake-bomb.png' },
                    { type: 'background', name: 'garden', ext: 'png', uri: 'embeded://assets/garden.png' },
                    { type: 'misc', name: 'emblem', ext: 'png', uri: 'embeded://assets/emblem.png' },
                ],
            },
        };
        const zip = new AdmZip();
        zip.addFile('card.json', Buffer.from(JSON.stringify(card), 'utf8'));
        zip.addFile('assets/icon.png', pngPixel);
        zip.addFile('assets/happy.png', pngPixel);
        zip.addFile('assets/fake-bomb.png', Buffer.alloc(8 * 1024 * 1024, 0));
        zip.addFile('assets/garden.png', pngPixel);
        zip.addFile('assets/emblem.png', pngPixel);

        const parsed = await new CharXParser(zip.toBuffer()).parse();
        expect(Buffer.isBuffer(parsed.avatar)).toBe(true);
        expect(parsed.avatar.equals(pngPixel)).toBe(true);
        expect(parsed.extractedBuffers.has('assets/fake-bomb.png')).toBe(false);

        // StagedCharXAssetsMap implements full Map iteration protocol lazily from disk.
        const entryKeys = [...parsed.extractedBuffers.keys()].sort();
        expect(entryKeys).toEqual(['assets/emblem.png', 'assets/garden.png', 'assets/happy.png']);
        expect(
            [...parsed.extractedBuffers.entries()]
                .map(([k, v]) => [k, v.equals(pngPixel)])
                .sort(([a], [b]) => a.localeCompare(b)),
        ).toEqual([
            ['assets/emblem.png', true],
            ['assets/garden.png', true],
            ['assets/happy.png', true],
        ]);
        expect([...parsed.extractedBuffers.values()].every((v) => v.equals(pngPixel))).toBe(true);
        expect([...parsed.extractedBuffers].length).toBe(3);
        const visited = [];
        parsed.extractedBuffers.forEach((buf, key) => visited.push([key, buf.equals(pngPixel)]));
        expect(visited).toHaveLength(3);

        const summary = persistCharXAssets(parsed.auxiliaryAssets, parsed.extractedBuffers, directories, 'Alice');
        expect(summary).toEqual({ sprites: 1, backgrounds: 1, misc: 1 });
        expect(fs.readFileSync(path.join(directories.characters, 'Alice', 'happy.png')).equals(pngPixel)).toBe(true);
        expect(fs.existsSync(path.join(directories.characters, 'Alice', 'fake-bomb.png'))).toBe(false);
        expect(fs.readFileSync(path.join(directories.characters, 'Alice', 'backgrounds', 'garden.png')).equals(pngPixel)).toBe(true);
        expect(fs.readFileSync(path.join(directories.userImages, 'Alice', 'emblem.png')).equals(pngPixel)).toBe(true);
        // Staging directory is cleaned up once persistCharXAssets completes.
        expect(parsed.extractedBuffers.size).toBe(0);

        const bombZip = new AdmZip();
        bombZip.addFile('card.json', Buffer.alloc(65 * 1024 * 1024, 0));
        await expect(new CharXParser(bombZip.toBuffer()).parse())
            .rejects.toMatchObject({ code: 'ZIP_ENTRY_TOO_LARGE', statusCode: 413 });
    });

    test('importFromCharX cleans up temporary staging directories on early empty-stem return and writeCard errors', async () => {
        const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        const zip = new AdmZip();
        zip.addFile('card.json', Buffer.from(JSON.stringify({
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'TempCleanupTest',
                assets: [
                    { type: 'icon', name: 'main', ext: 'png', uri: 'embeded://assets/icon.png' },
                    { type: 'emotion', name: 'smile', ext: 'png', uri: 'embeded://assets/smile.png' },
                ],
            },
        }), 'utf8'));
        zip.addFile('assets/icon.png', pngPixel);
        zip.addFile('assets/smile.png', pngPixel);

        const archivePath = path.join(tmpDir, 'cleanup-card.charx');
        fs.writeFileSync(archivePath, zip.toBuffer());

        const createdStagingDirs = [];
        const origMkdtemp = fs.promises.mkdtemp.bind(fs.promises);
        const mkdtempSpy = jest.spyOn(fs.promises, 'mkdtemp').mockImplementation(async (prefix, options) => {
            const dir = await origMkdtemp(prefix, options);
            if (String(prefix).includes('luker-charx-')) {
                createdStagingDirs.push(dir);
            }
            return dir;
        });

        try {
            const emptyStemResult = await importFromCharX(
                { handle: 'alice', directories },
                archivePath,
                {
                    resolveUniqueName: async () => '',
                    writeCard: async () => true,
                },
            );
            expect(emptyStemResult).toBe('');
            expect(createdStagingDirs).toHaveLength(1);
            expect(fs.existsSync(createdStagingDirs[0])).toBe(false);

            await expect(importFromCharX(
                { handle: 'alice', directories },
                archivePath,
                {
                    resolveUniqueName: async () => ' failure-target',
                    writeCard: async () => {
                        throw new Error('simulated writeCard failure');
                    },
                },
            )).rejects.toThrow('simulated writeCard failure');
            expect(createdStagingDirs).toHaveLength(2);
            expect(fs.existsSync(createdStagingDirs[1])).toBe(false);
        } finally {
            mkdtempSpy.mockRestore();
        }
    });
});
