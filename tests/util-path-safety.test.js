import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import {
    resolveFileInDirectory,
    sanitizeFileName,
    sanitizeSafeCharacterReplacements,
    setConfigFilePath,
} from '../src/util.js';

setConfigFilePath(new URL('../default/config.yaml', import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1'));
const { validateAssetFileName } = await import('../src/endpoints/assets.js');
const { getCharacterChatsFolder } = await import('../src/endpoints/characters.js');

describe('validateAssetFileName', () => {
    test('accepts a plain file name', () => {
        expect(validateAssetFileName('music_01.mp3').error).toBe(false);
    });

    test('rejects a missing or non-text file name', () => {
        for (const value of [undefined, null, 5, ['a.mp3'], { name: 'a.mp3' }]) {
            // @ts-expect-error Intentionally passing a wrong type
            expect(validateAssetFileName(value).error).toBe(true);
        }
    });

    test('rejects unsafe file names', () => {
        for (const value of ['../a.mp3', '.hidden', 'a b.mp3', 'a.exe']) {
            expect(validateAssetFileName(value).error).toBe(true);
        }
    });
});

describe('sanitizeFileName and getCharacterChatsFolder', () => {
    test('keeps plain names and strips disallowed characters', () => {
        expect(sanitizeFileName('Seraphina')).toBe('Seraphina');
        expect(sanitizeFileName('Seraphina.png')).toBe('Seraphina.png');
        expect(sanitizeFileName('a/b:c?')).toBe('abc');
        expect(sanitizeFileName('a:b', { replacement: sanitizeSafeCharacterReplacements })).toBe('a_b');
    });

    test('returns an empty string when nothing usable is left or value is not text', () => {
        for (const value of ['', '.', '..', '...', '/', '?:*', undefined, null, 5, ['a'], { name: 'a' }]) {
            expect(sanitizeFileName(value)).toBe('');
        }
    });

    test('derives safe character chats folders and rejects unsafe names', () => {
        expect(getCharacterChatsFolder('Seraphina.png')).toBe('Seraphina');
        expect(getCharacterChatsFolder('Seraphina1.png')).toBe('Seraphina1');
        for (const value of ['', '.png', undefined, 'a:b.png']) {
            expect(getCharacterChatsFolder(value)).toBe('');
        }
    });
});

describe('resolveFileInDirectory', () => {
    let base;
    let extension;
    let elsewhere;

    beforeAll(() => {
        base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-resolve-')));
        extension = path.join(base, 'extensions', 'example');
        elsewhere = path.join(base, 'elsewhere');
        fs.mkdirSync(path.join(extension, 'lib'), { recursive: true });
        fs.mkdirSync(elsewhere);
        fs.writeFileSync(path.join(extension, 'index.js'), '');
        fs.writeFileSync(path.join(extension, 'lib', 'helper.js'), '');
        fs.writeFileSync(path.join(elsewhere, 'other.js'), '');
        fs.symlinkSync(path.join(extension, 'lib'), path.join(extension, 'alias'), 'junction');
        fs.symlinkSync(elsewhere, path.join(extension, 'outside'), 'junction');
        fs.symlinkSync(extension, path.join(base, 'extensions', 'linked'), 'junction');
    });

    afterAll(() => {
        fs.rmSync(base, { recursive: true, force: true });
    });

    test('resolves files inside the directory and follows internal links', () => {
        expect(resolveFileInDirectory(extension, 'index.js')).toEqual({ root: extension, file: 'index.js' });
        expect(resolveFileInDirectory(extension, path.join('lib', 'helper.js'))).toEqual({ root: extension, file: path.join('lib', 'helper.js') });
        expect(resolveFileInDirectory(extension, path.join('alias', 'helper.js'))).toEqual({ root: extension, file: path.join('lib', 'helper.js') });
        expect(resolveFileInDirectory(path.join(base, 'extensions', 'linked'), 'index.js')).toEqual({ root: extension, file: 'index.js' });
    });

    test('returns null for missing files and paths escaping the directory', () => {
        expect(resolveFileInDirectory(extension, 'missing.js')).toBeNull();
        expect(resolveFileInDirectory(path.join(base, 'missing'), 'index.js')).toBeNull();
        expect(resolveFileInDirectory(extension, path.join('..', '..', 'elsewhere', 'other.js'))).toBeNull();
        expect(resolveFileInDirectory(extension, path.join('outside', 'other.js'))).toBeNull();
    });
});
