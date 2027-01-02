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

    test('CharXParser streams auxiliary assets to disk without holding them in memory, skips zero-filled fakes, and rejects oversized card.json', async () => {
        const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
        const taggedPng = (tag) => Buffer.concat([pngPixel, Buffer.from(tag, 'utf8')]);
        const payloads = {
            happy: taggedPng('happy'),
            cn1: taggedPng('cn1'),
            cn2: taggedPng('cn2'),
            joyBang: taggedPng('joyBang'),
            joyQ: taggedPng('joyQ'),
            joyOne: taggedPng('joyOne'),
            garden: taggedPng('garden'),
            bgCn1: taggedPng('bgCn1'),
            bgCn2: taggedPng('bgCn2'),
            emblem: taggedPng('emblem'),
            mapBang: taggedPng('mapBang'),
            mapQ: taggedPng('mapQ'),
            mapWebp: taggedPng('mapWebp'),
        };
        const card = {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'Alice',
                assets: [
                    { type: 'icon', name: 'main', ext: 'png', uri: 'embeded://assets/icon.png' },
                    { type: 'emotion', name: 'happy', ext: 'png', uri: 'embeded://assets/happy.png' },
                    { type: 'emotion', name: '开心1', ext: 'png', uri: 'embeded://assets/cn1.png' },
                    { type: 'emotion', name: '生气1', ext: 'png', uri: 'embeded://assets/cn2.png' },
                    { type: 'emotion', name: 'joy!', ext: 'png', uri: 'embeded://assets/joy-bang.png' },
                    { type: 'emotion', name: 'joy?', ext: 'png', uri: 'embeded://assets/joy-q.png' },
                    { type: 'emotion', name: 'joy-1', ext: 'png', uri: 'embeded://assets/joy-1.png' },
                    // Duplicate reference to the same zipPath under the same normalized key should be deduplicated.
                    { type: 'expression', name: 'joy!', ext: 'png', uri: 'embeded://assets/joy-bang.png' },
                    { type: 'emotion', name: 'fake-bomb', ext: 'png', uri: 'embeded://assets/fake-bomb.png' },
                    { type: 'background', name: 'garden', ext: 'png', uri: 'embeded://assets/garden.png' },
                    { type: 'background', name: '教室1', ext: 'png', uri: 'embeded://assets/bg-cn1.png' },
                    { type: 'background', name: '海边1', ext: 'png', uri: 'embeded://assets/bg-cn2.png' },
                    { type: 'misc', name: 'emblem', ext: 'png', uri: 'embeded://assets/emblem.png' },
                    { type: 'x-map', name: 'map!', ext: 'png', uri: 'embeded://assets/map-bang.png' },
                    { type: 'x-map', name: 'map?', ext: 'png', uri: 'embeded://assets/map-q.png' },
                    { type: 'x-map', name: 'map', ext: 'webp', uri: 'embeded://assets/map.webp' },
                ],
            },
        };
        const zip = new AdmZip();
        zip.addFile('card.json', Buffer.from(JSON.stringify(card), 'utf8'));
        zip.addFile('assets/icon.png', pngPixel);
        zip.addFile('assets/happy.png', payloads.happy);
        zip.addFile('assets/cn1.png', payloads.cn1);
        zip.addFile('assets/cn2.png', payloads.cn2);
        zip.addFile('assets/joy-bang.png', payloads.joyBang);
        zip.addFile('assets/joy-q.png', payloads.joyQ);
        zip.addFile('assets/joy-1.png', payloads.joyOne);
        zip.addFile('assets/fake-bomb.png', Buffer.alloc(8 * 1024 * 1024, 0));
        zip.addFile('assets/garden.png', payloads.garden);
        zip.addFile('assets/bg-cn1.png', payloads.bgCn1);
        zip.addFile('assets/bg-cn2.png', payloads.bgCn2);
        zip.addFile('assets/emblem.png', payloads.emblem);
        zip.addFile('assets/map-bang.png', payloads.mapBang);
        zip.addFile('assets/map-q.png', payloads.mapQ);
        zip.addFile('assets/map.webp', payloads.mapWebp);

        const parsed = await new CharXParser(zip.toBuffer()).parse();
        expect(Buffer.isBuffer(parsed.avatar)).toBe(true);
        expect(parsed.avatar.equals(pngPixel)).toBe(true);
        expect(parsed.extractedBuffers.has('assets/fake-bomb.png')).toBe(false);

        // StagedCharXAssetsMap implements full Map iteration protocol lazily from disk.
        expect([...parsed.extractedBuffers.keys()].length).toBe(13);
        expect([...parsed.extractedBuffers.values()].every((v) => v.subarray(0, pngPixel.length).equals(pngPixel))).toBe(true);
        expect([...parsed.extractedBuffers].length).toBe(13);
        const visited = [];
        parsed.extractedBuffers.forEach((buf, key) => visited.push([key, buf.length]));
        expect(visited).toHaveLength(13);

        const summary = persistCharXAssets(parsed.auxiliaryAssets, parsed.extractedBuffers, directories, 'Alice');
        expect(summary).toEqual({ sprites: 6, backgrounds: 3, misc: 4 });

        const spriteDir = path.join(directories.characters, 'Alice');
        const bgDir = path.join(spriteDir, 'backgrounds');
        const miscDir = path.join(directories.userImages, 'Alice');
        expect(fs.readFileSync(path.join(spriteDir, 'happy.png')).equals(payloads.happy)).toBe(true);
        expect(fs.readFileSync(path.join(spriteDir, '开心1.png')).equals(payloads.cn1)).toBe(true);
        expect(fs.readFileSync(path.join(spriteDir, '生气1.png')).equals(payloads.cn2)).toBe(true);
        expect(fs.readFileSync(path.join(spriteDir, 'joy.png')).equals(payloads.joyBang)).toBe(true);
        expect(fs.readFileSync(path.join(spriteDir, 'joy-2.png')).equals(payloads.joyQ)).toBe(true);
        expect(fs.readFileSync(path.join(spriteDir, 'joy-1.png')).equals(payloads.joyOne)).toBe(true);
        expect(fs.existsSync(path.join(spriteDir, 'fake-bomb.png'))).toBe(false);
        expect(fs.readFileSync(path.join(bgDir, 'garden.png')).equals(payloads.garden)).toBe(true);
        expect(fs.readFileSync(path.join(bgDir, '教室1.png')).equals(payloads.bgCn1)).toBe(true);
        expect(fs.readFileSync(path.join(bgDir, '海边1.png')).equals(payloads.bgCn2)).toBe(true);
        expect(fs.readFileSync(path.join(miscDir, 'emblem.png')).equals(payloads.emblem)).toBe(true);
        expect(fs.readFileSync(path.join(miscDir, 'map.png')).equals(payloads.mapBang)).toBe(true);
        expect(fs.readFileSync(path.join(miscDir, 'map_1.png')).equals(payloads.mapQ)).toBe(true);
        expect(fs.readFileSync(path.join(miscDir, 'map.webp')).equals(payloads.mapWebp)).toBe(true);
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
