import { afterEach, beforeEach, describe, test, expect, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { extractFileFromZipBuffer, extractFilesFromZipBuffer, getImageBuffers, getImages, readFirstLine } from '../src/util';
import { extractImagesToDirectory } from '../src/util/zip.js';
import { MEDIA_REQUEST_TYPE } from '../src/constants';

describe('getImages', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-getimages-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeFile(name, mtimeMs = null) {
        const filePath = path.join(tmpDir, name);
        fs.writeFileSync(filePath, '');
        if (mtimeMs !== null) {
            const secs = mtimeMs / 1000;
            fs.utimesSync(filePath, secs, secs);
        }
    }

    test('sorts by name with natural collation', () => {
        writeFile('b.png');
        writeFile('a.png');
        writeFile('c.png');
        expect(getImages(tmpDir, 'name')).toEqual(['a.png', 'b.png', 'c.png']);
    });

    test('sorts by date oldest-first using file mtime', () => {
        writeFile('newest.png', 3_000_000);
        writeFile('oldest.png', 1_000_000);
        writeFile('middle.png', 2_000_000);
        expect(getImages(tmpDir, 'date')).toEqual(['oldest.png', 'middle.png', 'newest.png']);
    });

    test('falls back to mtime 0 if a file disappears between readdir and stat', () => {
        writeFile('survivor.png', 2_000_000);
        writeFile('ghost.png', 1_000_000);
        const realStat = fs.statSync;
        const spy = jest.spyOn(fs, 'statSync').mockImplementation((p, ...rest) => {
            if (typeof p === 'string' && p.endsWith('ghost.png')) {
                const err = new Error('ENOENT');
                err.code = 'ENOENT';
                throw err;
            }
            return realStat(p, ...rest);
        });
        try {
            expect(getImages(tmpDir, 'date')).toEqual(['ghost.png', 'survivor.png']);
        } finally {
            spy.mockRestore();
        }
    });

    test('propagates non-ENOENT stat errors (e.g. EACCES) instead of masking them', () => {
        writeFile('readable.png', 1_000_000);
        writeFile('forbidden.png', 2_000_000);
        const realStat = fs.statSync;
        const spy = jest.spyOn(fs, 'statSync').mockImplementation((p, ...rest) => {
            if (typeof p === 'string' && p.endsWith('forbidden.png')) {
                const err = new Error('EACCES');
                err.code = 'EACCES';
                throw err;
            }
            return realStat(p, ...rest);
        });
        try {
            expect(() => getImages(tmpDir, 'date')).toThrow(/EACCES/);
        } finally {
            spy.mockRestore();
        }
    });

    test('filters to image types by default', () => {
        writeFile('keep.png');
        writeFile('keep.jpg');
        writeFile('drop.mp4');
        writeFile('drop.mp3');
        writeFile('drop.txt');
        writeFile('no-extension');
        expect(getImages(tmpDir, 'name')).toEqual(['keep.jpg', 'keep.png']);
    });

    test('filters to video types when requested', () => {
        writeFile('drop.png');
        writeFile('keep.mp4');
        writeFile('keep.webm');
        expect(getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.VIDEO)).toEqual(['keep.mp4', 'keep.webm']);
    });

    test('filters to audio types when requested', () => {
        writeFile('drop.png');
        writeFile('keep.mp3');
        writeFile('keep.wav');
        expect(getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.AUDIO)).toEqual(['keep.mp3', 'keep.wav']);
    });

    test('accepts combined media-type bitmask', () => {
        writeFile('img.png');
        writeFile('clip.mp4');
        writeFile('song.mp3');
        const result = getImages(tmpDir, 'name', MEDIA_REQUEST_TYPE.IMAGE | MEDIA_REQUEST_TYPE.AUDIO);
        expect(result).toEqual(['img.png', 'song.mp3']);
    });

    test('skips subdirectories', () => {
        writeFile('real.png');
        fs.mkdirSync(path.join(tmpDir, 'sub.png'));
        expect(getImages(tmpDir, 'name')).toEqual(['real.png']);
    });

    test('returns empty array for an empty directory', () => {
        expect(getImages(tmpDir, 'name')).toEqual([]);
        expect(getImages(tmpDir, 'date')).toEqual([]);
    });
});

describe('extractFileFromZipBuffer and extractFilesFromZipBuffer', () => {
    test('extracts present entries and returns null or partial Map when absent from a valid archive', async () => {
        const zip = new AdmZip();
        zip.addFile('manifest.json', Buffer.from('{"ok":true}', 'utf8'));
        zip.addFile('assets/icon.png', Buffer.from('png-bytes', 'utf8'));
        const validBuf = zip.toBuffer();

        const manifest = await extractFileFromZipBuffer(validBuf, '.json');
        expect(manifest?.toString('utf8')).toBe('{"ok":true}');
        expect(await extractFileFromZipBuffer(validBuf, '.yaml')).toBeNull();

        const files = await extractFilesFromZipBuffer(validBuf, ['assets/icon.png', 'assets/missing.png']);
        expect(files.get('assets/icon.png')?.toString('utf8')).toBe('png-bytes');
        expect(files.has('assets/missing.png')).toBe(false);
    });

    test('rejects with decompression error when given a corrupt ZIP buffer instead of returning null or empty Map', async () => {
        const corrupt = Buffer.from('not-a-valid-zip-archive-at-all', 'utf8');
        await expect(extractFileFromZipBuffer(corrupt, '.json')).rejects.toThrow();
        await expect(extractFilesFromZipBuffer(corrupt, ['card.json'])).rejects.toThrow();
    });

    test('aborts streaming extraction with 413 when an entry or total archive exceeds byte ceilings', async () => {
        const zip = new AdmZip();
        zip.addFile('bomb.json', Buffer.alloc(4 * 1024 * 1024, 0));
        zip.addFile('a.png', Buffer.alloc(2 * 1024 * 1024, 0));
        zip.addFile('b.png', Buffer.alloc(2 * 1024 * 1024, 0));
        const bombBuf = zip.toBuffer();

        await expect(extractFileFromZipBuffer(bombBuf, '.json', { maxEntryBytes: 1024 * 1024 }))
            .rejects.toMatchObject({ code: 'ZIP_ENTRY_TOO_LARGE', statusCode: 413 });

        await expect(extractFilesFromZipBuffer(bombBuf, ['a.png', 'b.png'], {
            maxEntryBytes: 3 * 1024 * 1024,
            maxTotalBytes: 3 * 1024 * 1024,
        })).rejects.toMatchObject({ code: 'ZIP_TOTAL_TOO_LARGE', statusCode: 413 });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-zip-bomb-'));
        try {
            const zipPath = path.join(tmpDir, 'bomb.zip');
            fs.writeFileSync(zipPath, bombBuf);
            await expect(getImageBuffers(zipPath, {
                maxEntryBytes: 3 * 1024 * 1024,
                maxTotalBytes: 3 * 1024 * 1024,
            })).rejects.toMatchObject({ code: 'ZIP_TOTAL_TOO_LARGE', statusCode: 413 });
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('extractImagesToDirectory streams valid images to disk, replaces same-stem sprites, and drops zero-filled fake images', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-zip-extract-'));
        const destDir = path.join(tmpDir, 'sprites');
        fs.mkdirSync(destDir, { recursive: true });
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            // Existing sprite with same stem but different extension must be replaced on commit.
            fs.writeFileSync(path.join(destDir, 'joy.jpg'), Buffer.from([0xFF, 0xD8, 0xFF, 0xD9]));

            const pngPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
            const jpegStub = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]);
            const zip = new AdmZip();
            zip.addFile('pack/joy.png', pngPixel);
            zip.addFile('pack/sad.jpeg', jpegStub);
            // 16 MiB zero-filled fake PNG compresses to ~16 KiB; magic check must reject without writing to disk.
            zip.addFile('pack/zero-bomb.png', Buffer.alloc(16 * 1024 * 1024, 0));
            zip.addFile('__MACOSX/._joy.png', Buffer.alloc(64, 0));
            const zipPath = path.join(tmpDir, 'pack.zip');
            fs.writeFileSync(zipPath, zip.toBuffer());

            const result = await extractImagesToDirectory(zipPath, destDir);
            expect(result).toEqual({ count: 2 });

            const written = fs.readdirSync(destDir).sort();
            expect(written).toEqual(['joy.png', 'sad.jpeg']);
            expect(fs.readFileSync(path.join(destDir, 'joy.png')).equals(pngPixel)).toBe(true);
            expect(fs.readFileSync(path.join(destDir, 'sad.jpeg')).equals(jpegStub)).toBe(true);
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('readFirstLine', () => {
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-firstline-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test.each([
        ['a file with more lines', 'first\nsecond', 'first'],
        ['Windows line endings', 'first\r\nsecond', 'first'],
        ['a line without an end', 'first', 'first'],
        ['an empty file', '', ''],
        ['a line that is longer than one read', `${'x'.repeat(200000)}\nsecond`, 'x'.repeat(200000)],
    ])('reads %s and releases file handle so file can be replaced', async (_name, text, expected) => {
        const filePath = path.join(tmpDir, 'chat.jsonl');
        fs.writeFileSync(filePath, text);

        expect(await readFirstLine(filePath)).toBe(expected);

        const replacementPath = path.join(tmpDir, 'replacement.jsonl');
        fs.writeFileSync(replacementPath, 'replaced\n');
        fs.renameSync(replacementPath, filePath);
        expect(await readFirstLine(filePath)).toBe('replaced');
    });

    test('rejects if the file can not be read', async () => {
        await expect(readFirstLine(path.join(tmpDir, 'missing.jsonl'))).rejects.toThrow('ENOENT');
    });
});
