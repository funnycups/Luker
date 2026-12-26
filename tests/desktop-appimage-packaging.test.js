import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from '@jest/globals';
import { detectInstallFlavour } from '../desktop-app/install-flavour.js';
import { replaceRunningAppImage } from '../desktop-app/appimage-update.js';

describe('detectInstallFlavour', () => {
    function packageTypeFile(content) {
        const dir = mkdtempSync(join(tmpdir(), 'luker-flavour-'));
        const file = join(dir, 'package-type');
        writeFileSync(file, content);
        return file;
    }

    test('reads the appimage marker from the environment first', () => {
        expect(detectInstallFlavour({
            appImagePath: '/home/u/Apps/Luker.AppImage',
            packageTypePath: packageTypeFile('deb'),
            isPackaged: true,
        })).toBe('appimage');
    });

    test('falls back to the package type electron-builder writes', () => {
        expect(detectInstallFlavour({ packageTypePath: packageTypeFile('deb\n'), isPackaged: true })).toBe('deb');
        expect(detectInstallFlavour({ packageTypePath: packageTypeFile('rpm\n'), isPackaged: true })).toBe('rpm');
    });

    test('reports unknown for a source run and for a package type it does not know', () => {
        expect(detectInstallFlavour({ isPackaged: false })).toBe('');
        expect(detectInstallFlavour({ packageTypePath: packageTypeFile('snap'), isPackaged: true })).toBe('');
        expect(detectInstallFlavour({ packageTypePath: '/nonexistent/package-type', isPackaged: true })).toBe('');
    });
});

describe('replaceRunningAppImage', () => {
    function scratch() {
        const dir = mkdtempSync(join(tmpdir(), 'luker-appimage-'));
        const target = join(dir, 'Luker.AppImage');
        writeFileSync(target, 'old');
        chmodSync(target, 0o755);
        const download = join(mkdtempSync(join(tmpdir(), 'luker-download-')), 'download');
        writeFileSync(download, 'new');
        return { dir, target, download };
    }

    test('swaps the file in place, preserves executable bits, and leaves nothing behind', async () => {
        const { dir, target, download } = scratch();
        expect(await replaceRunningAppImage({ appImagePath: target, downloadPath: download })).toBe(target);
        expect(readFileSync(target, 'utf8')).toBe('new');
        expect(readdirSync(dir)).toEqual(['Luker.AppImage']);
        expect(statSync(target).mode & 0o111).toBe(0o111);
    });

    test('throws and leaves no temporary file when the directory is not writable', async () => {
        const { dir, target, download } = scratch();
        chmodSync(dir, 0o555);
        try {
            await expect(replaceRunningAppImage({ appImagePath: target, downloadPath: download })).rejects.toThrow();
            expect(readdirSync(dir)).toEqual(['Luker.AppImage']);
        } finally {
            chmodSync(dir, 0o755);
        }
    });

    test('removes the staged file when the swap fails', async () => {
        const { dir, download } = scratch();
        const blocked = join(dir, 'blocked');
        mkdirSync(blocked);
        writeFileSync(join(blocked, 'keep'), 'x');
        await expect(replaceRunningAppImage({ appImagePath: blocked, downloadPath: download })).rejects.toThrow();
        expect(existsSync(`${blocked}.update`)).toBe(false);
    });
});
