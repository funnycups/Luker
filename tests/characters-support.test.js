import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';

import { AVATAR_WIDTH, AVATAR_HEIGHT, DEFAULT_AVATAR_PATH } from '../src/constants.js';
import { Jimp } from '../src/jimp.js';
import { hasNativeCapability } from '../src/native/binding.js';
import {
    PatchTestFailedError,
    PatchMissingParentError,
    UnsupportedPatchOpError,
} from '../src/storage/errors.js';
import {
    CharacterDomainError,
    CharacterValidationError,
    CharacterNotFoundError,
    CharacterInvalidResourceError,
    CharacterForbiddenError,
} from '../src/characters/errors.js';
import {
    isDirectoryCaseInsensitive,
    normalizeCharacterLockKey,
    resolveCharacterOutputFileName,
    withCharacterFileLocks,
} from '../src/characters/locks.js';
import {
    applyAvatarCropResize,
    parseImageBuffer,
    tryReadImage,
    loadAvatarImageBuffer,
} from '../src/characters/avatar.js';
import {
    CHARACTER_STATE_FILE_PREFIX,
    CHARACTER_STATE_FILE_SUFFIX,
    normalizeCharacterStateNamespace,
    getCharacterStateSidecarPath,
    readCharacterStateSidecar,
    writeCharacterStateSidecar,
    patchCharacterStateSidecar,
    deleteCharacterStateSidecar,
    getAllCharacterStateSidecarPaths,
    readAllCharacterStateSidecars,
    renameAllCharacterStateSidecars,
} from '../src/characters/state.js';

describe('src/characters/errors.js', () => {
    test('provides default and custom status, code, and details across error types', () => {
        const defaultValidation = new CharacterValidationError('Missing avatar');
        expect(defaultValidation).toBeInstanceOf(Error);
        expect(defaultValidation).toBeInstanceOf(CharacterDomainError);
        expect(defaultValidation.name).toBe('CharacterValidationError');
        expect(defaultValidation.message).toBe('Missing avatar');
        expect(defaultValidation.code).toBe('invalid_args');
        expect(defaultValidation.status).toBe(400);
        expect(defaultValidation.details).toBeUndefined();

        const customValidation = new CharacterValidationError('Bad field', {
            code: 'bad_field',
            status: 422,
            details: { field: 'name' },
        });
        expect(customValidation.code).toBe('bad_field');
        expect(customValidation.status).toBe(422);
        expect(customValidation.details).toEqual({ field: 'name' });

        const defaultNotFound = new CharacterNotFoundError();
        expect(defaultNotFound).toBeInstanceOf(Error);
        expect(defaultNotFound).toBeInstanceOf(CharacterDomainError);
        expect(defaultNotFound.name).toBe('CharacterNotFoundError');
        expect(defaultNotFound.message).toBe('Character not found.');
        expect(defaultNotFound.code).toBe('not_found');
        expect(defaultNotFound.status).toBe(404);
        expect(defaultNotFound.details).toBeUndefined();

        const customNotFound = new CharacterNotFoundError('Gone', {
            code: 'missing_card',
            details: { avatar: 'Alice.png' },
        });
        expect(customNotFound.message).toBe('Gone');
        expect(customNotFound.code).toBe('missing_card');
        expect(customNotFound.status).toBe(404);
        expect(customNotFound.details).toEqual({ avatar: 'Alice.png' });

        const invalidResource = new CharacterInvalidResourceError('Corrupt PNG', {
            code: 'corrupt_card',
            details: { file: 'Alice.png' },
        });
        expect(invalidResource).toBeInstanceOf(Error);
        expect(invalidResource).toBeInstanceOf(CharacterDomainError);
        expect(invalidResource.name).toBe('CharacterInvalidResourceError');
        expect(invalidResource.code).toBe('corrupt_card');
        expect(invalidResource.status).toBe(422);
        expect(invalidResource.details).toEqual({ file: 'Alice.png' });
        expect(new CharacterInvalidResourceError('Unreadable').code).toBe('invalid_resource');

        const defaultForbidden = new CharacterForbiddenError();
        expect(defaultForbidden).toBeInstanceOf(Error);
        expect(defaultForbidden).toBeInstanceOf(CharacterDomainError);
        expect(defaultForbidden.name).toBe('CharacterForbiddenError');
        expect(defaultForbidden.message).toBe('Forbidden.');
        expect(defaultForbidden.code).toBe('forbidden');
        expect(defaultForbidden.status).toBe(403);
        expect(defaultForbidden.details).toBeUndefined();

        const customForbidden = new CharacterForbiddenError('Unsafe name', {
            code: 'unsafe_filename',
            details: { avatar: '../evil.png' },
        });
        expect(customForbidden.message).toBe('Unsafe name');
        expect(customForbidden.code).toBe('unsafe_filename');
        expect(customForbidden.status).toBe(403);
        expect(customForbidden.details).toEqual({ avatar: '../evil.png' });
    });
});

describe('src/characters/locks.js', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-char-locks-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('serializes concurrent reversed multi-path locks without deadlocking', async () => {
        const pathA = path.join(tempDir, 'Alpha.png');
        const pathB = path.join(tempDir, 'Beta.png');
        const events = [];

        await Promise.all([
            withCharacterFileLocks([pathA, pathB], async () => {
                events.push('first:enter');
                await new Promise(resolve => setTimeout(resolve, 25));
                events.push('first:exit');
            }),
            withCharacterFileLocks([pathB, pathA], async () => {
                events.push('second:enter');
                await new Promise(resolve => setTimeout(resolve, 10));
                events.push('second:exit');
            }),
        ]);

        expect(events).toEqual([
            'first:enter',
            'first:exit',
            'second:enter',
            'second:exit',
        ]);
    });

    test('allows re-entrant lock acquisition within the same async call stack', async () => {
        const pathA = path.join(tempDir, 'Alpha.png');
        const pathB = path.join(tempDir, 'Beta.png');
        const events = [];

        const outer = withCharacterFileLocks([pathA], async () => {
            events.push('outer:enter');
            const innerValue = await withCharacterFileLocks([pathA, pathB], async () => {
                events.push('inner:enter');
                await new Promise(resolve => setTimeout(resolve, 15));
                events.push('inner:exit');
                return 42;
            });
            events.push('outer:exit');
            return innerValue;
        });

        const bystander = withCharacterFileLocks([pathA], async () => {
            events.push('bystander:enter');
            events.push('bystander:exit');
        });

        const [outerResult] = await Promise.all([outer, bystander]);
        expect(outerResult).toBe(42);
        expect(events).toEqual([
            'outer:enter',
            'inner:enter',
            'inner:exit',
            'outer:exit',
            'bystander:enter',
            'bystander:exit',
        ]);
    });

    test('releases lock if task throws and skips empty lock lists', async () => {
        const pathA = path.join(tempDir, 'Alpha.png');

        await expect(withCharacterFileLocks([pathA], async () => {
            throw new Error('boom');
        })).rejects.toThrow('boom');

        const recovered = await withCharacterFileLocks([pathA], async () => 'ok');
        expect(recovered).toBe('ok');

        const direct = await withCharacterFileLocks(['', null], async () => 'no-locks');
        expect(direct).toBe('no-locks');
    });

    test('rejects out-of-order nested lock expansion to prevent AB-BA deadlocks', async () => {
        const pathA = path.join(tempDir, 'Alpha.png');
        const pathB = path.join(tempDir, 'Beta.png');

        await expect(
            withCharacterFileLocks([pathB], async () => {
                await withCharacterFileLocks([pathA], async () => 'unreachable');
            }),
        ).rejects.toThrow(/out-of-order nested lock acquisition/);

        // Same-path re-entry remains allowed after rejection releases the outer lock.
        const reentered = await withCharacterFileLocks([pathB], async () =>
            withCharacterFileLocks([pathB], async () => 'same-ok'));
        expect(reentered).toBe('same-ok');
    });

    test('normalizes lock keys according to directory case sensitivity', () => {
        const mixedDir = path.join(tempDir, 'MixedCaseDir');
        fs.mkdirSync(mixedDir, { recursive: true });
        const caseInsensitive = isDirectoryCaseInsensitive(mixedDir);
        expect(typeof caseInsensitive).toBe('boolean');

        const canonicalMixedDir = fs.realpathSync.native(mixedDir);
        const expectedUpper = path.join(canonicalMixedDir, 'Keeper.PNG');
        const expectedLower = path.join(canonicalMixedDir, 'keeper.png');
        const keyUpper = normalizeCharacterLockKey(path.join(mixedDir, 'Keeper.PNG'));
        const keyLower = normalizeCharacterLockKey(path.join(mixedDir, 'keeper.png'));
        expect(keyUpper).toBe(caseInsensitive ? expectedUpper.toLowerCase() : expectedUpper);
        expect(keyLower).toBe(caseInsensitive ? expectedLower.toLowerCase() : expectedLower);
        expect(keyUpper === keyLower).toBe(caseInsensitive);
    });

    test('resolveCharacterOutputFileName preserves uppercase .PNG for same stem and defaults to .png otherwise', () => {
        const charsDir = path.join(tempDir, 'characters');
        fs.mkdirSync(charsDir, { recursive: true });

        expect(
            resolveCharacterOutputFileName(charsDir, path.join(charsDir, 'Keeper.PNG'), 'Keeper'),
        ).toBe('Keeper.PNG');

        expect(
            resolveCharacterOutputFileName(charsDir, path.join(charsDir, 'Keeper.PNG'), 'Renamed'),
        ).toBe('Renamed.png');

        expect(
            resolveCharacterOutputFileName(charsDir, path.join(tempDir, 'uploads', 'Keeper.PNG'), 'Keeper'),
        ).toBe('Keeper.png');

        expect(
            resolveCharacterOutputFileName(charsDir, Buffer.from('png'), 'Keeper'),
        ).toBe('Keeper.png');

        expect(
            resolveCharacterOutputFileName(charsDir, path.join(charsDir, 'Keeper.PNG'), 'Keeper', {
                outputFileName: 'Explicit.PNG',
            }),
        ).toBe('Explicit.PNG');
    });
});

describe('src/characters/avatar.js', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-char-avatar-'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('applyAvatarCropResize throws TypeError for non-Jimp input', async () => {
        await expect(applyAvatarCropResize(null)).rejects.toThrow(TypeError);
        await expect(applyAvatarCropResize({})).rejects.toThrow(TypeError);
        await expect(applyAvatarCropResize(Buffer.from('not-jimp'))).rejects.toThrow(TypeError);
    });

    test('applyAvatarCropResize crops and resizes to AVATAR_WIDTH x AVATAR_HEIGHT when want_resize is true', async () => {
        const source = new Jimp({ width: 200, height: 150, color: 0x336699ff });
        const resizedBuffer = await applyAvatarCropResize(source, {
            x: 20,
            y: 10,
            width: 100,
            height: 80,
            want_resize: true,
        });

        expect(Buffer.isBuffer(resizedBuffer)).toBe(true);
        const decodedResized = await Jimp.fromBuffer(resizedBuffer);
        expect(decodedResized.bitmap.width).toBe(AVATAR_WIDTH);
        expect(decodedResized.bitmap.height).toBe(AVATAR_HEIGHT);

        const sourceUnresized = new Jimp({ width: 200, height: 150, color: 0x996633ff });
        const croppedOnlyBuffer = await applyAvatarCropResize(sourceUnresized, {
            x: 10,
            y: 15,
            width: 60,
            height: 50,
            want_resize: false,
        });
        const decodedCropped = await Jimp.fromBuffer(croppedOnlyBuffer);
        expect(decodedCropped.bitmap.width).toBe(60);
        expect(decodedCropped.bitmap.height).toBe(50);

        const sourceUncropped = new Jimp({ width: 64, height: 48, color: 0x112233ff });
        const uncroppedBuffer = await applyAvatarCropResize(sourceUncropped, null);
        const decodedUncropped = await Jimp.fromBuffer(uncroppedBuffer);
        expect(decodedUncropped.bitmap.width).toBe(64);
        expect(decodedUncropped.bitmap.height).toBe(48);
    });

    test('parseImageBuffer and tryReadImage process valid PNG inputs and tryReadImage falls back on unsupported file bytes', async () => {
        const img = new Jimp({ width: 120, height: 120, color: 0x445566ff });
        const pngBuffer = await img.getBuffer('image/png');

        const parsedBuffer = await parseImageBuffer(pngBuffer, {
            x: 0,
            y: 0,
            width: 50,
            height: 50,
            want_resize: true,
        });
        const decodedParsed = await Jimp.fromBuffer(parsedBuffer);
        expect(decodedParsed.bitmap.width).toBe(AVATAR_WIDTH);
        expect(decodedParsed.bitmap.height).toBe(AVATAR_HEIGHT);

        const pngPath = path.join(tempDir, 'avatar.png');
        fs.writeFileSync(pngPath, pngBuffer);
        const readBuffer = await tryReadImage(pngPath);
        const decodedRead = await Jimp.fromBuffer(readBuffer);
        expect(decodedRead.bitmap.width).toBe(120);
        expect(decodedRead.bitmap.height).toBe(120);

        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const apngStubPath = path.join(tempDir, 'animated.png');
        const rawBytes = Buffer.from('non-jimp-apng-bytes');
        fs.writeFileSync(apngStubPath, rawBytes);
        const rawFallback = await tryReadImage(apngStubPath);
        expect(rawFallback.equals(rawBytes)).toBe(true);
        expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    test('loadAvatarImageBuffer loads valid buffers/paths, honors allowMissingInputFallback, and falls back to DEFAULT_AVATAR_PATH', async () => {
        const img = new Jimp({ width: 90, height: 90, color: 0x224466ff });
        const pngBuffer = await img.getBuffer('image/png');
        const pngPath = path.join(tempDir, 'source.png');
        fs.writeFileSync(pngPath, pngBuffer);

        const loadedFromBuffer = await loadAvatarImageBuffer(pngBuffer, {
            x: 0,
            y: 0,
            width: 40,
            height: 40,
            want_resize: true,
        }, { allowMissingInputFallback: false });
        const decodedFromBuffer = await Jimp.fromBuffer(loadedFromBuffer);
        expect(decodedFromBuffer.bitmap.width).toBe(AVATAR_WIDTH);
        expect(decodedFromBuffer.bitmap.height).toBe(AVATAR_HEIGHT);

        const loadedFromPath = await loadAvatarImageBuffer(pngPath, undefined, { allowMissingInputFallback: false });
        const decodedFromPath = await Jimp.fromBuffer(loadedFromPath);
        expect(decodedFromPath.bitmap.width).toBe(90);
        expect(decodedFromPath.bitmap.height).toBe(90);

        const missingPath = path.join(tempDir, 'missing.png');

        await expect(
            loadAvatarImageBuffer(missingPath, undefined, { allowMissingInputFallback: false }),
        ).rejects.toThrow(`Source character image is missing: ${missingPath}`);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const defaultAvatarBytes = fs.readFileSync(DEFAULT_AVATAR_PATH);

        const fallbackFromMissing = await loadAvatarImageBuffer(missingPath);
        expect(Buffer.isBuffer(fallbackFromMissing)).toBe(true);
        expect(fallbackFromMissing.equals(defaultAvatarBytes)).toBe(true);
        await expect(Jimp.fromBuffer(fallbackFromMissing)).resolves.toBeInstanceOf(Jimp);

        const fallbackFromBadBuffer = await loadAvatarImageBuffer(Buffer.from('invalid-bytes'));
        expect(fallbackFromBadBuffer.equals(defaultAvatarBytes)).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    test('loadAvatarImageBuffer passes valid PNG buffers and files through without invoking Jimp when no crop is specified', async () => {
        const img = new Jimp({ width: 64, height: 64, color: 0x123456ff });
        const pngBuffer = await img.getBuffer('image/png');
        const bmpBuffer = await img.getBuffer('image/bmp');
        const pngPath = path.join(tempDir, 'passthrough.png');
        fs.writeFileSync(pngPath, pngBuffer);

        const jimpReadSpy = jest.spyOn(Jimp, 'read');
        const jimpFromBufferSpy = jest.spyOn(Jimp, 'fromBuffer');

        const fromBuf = await loadAvatarImageBuffer(pngBuffer, undefined, { allowMissingInputFallback: false });
        const fromPath = await loadAvatarImageBuffer(pngPath, undefined, { allowMissingInputFallback: false });
        expect(fromBuf.equals(pngBuffer)).toBe(true);
        expect(fromPath.equals(pngBuffer)).toBe(true);
        expect(jimpReadSpy).not.toHaveBeenCalled();
        expect(jimpFromBufferSpy).not.toHaveBeenCalled();

        // Non-PNG buffers without crop convert to PNG natively when the C++20
        // image engine is attached, or through Jimp on desktop JS fallback.
        const convertedBmp = await loadAvatarImageBuffer(bmpBuffer, undefined, { allowMissingInputFallback: false });
        expect(jimpFromBufferSpy).toHaveBeenCalledTimes(hasNativeCapability('image') ? 0 : 1);
        expect(convertedBmp.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    });
});

describe('src/characters/state.js', () => {
    let tempDir;
    let charPath;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-char-state-'));
        charPath = path.join(tempDir, 'characters', 'Keeper.PNG');
        fs.mkdirSync(path.dirname(charPath), { recursive: true });
        fs.writeFileSync(charPath, Buffer.from('stub-card'));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('exports canonical prefix/suffix and normalizes namespaces with 96-char limit', () => {
        expect(CHARACTER_STATE_FILE_PREFIX).toBe('.state.');
        expect(CHARACTER_STATE_FILE_SUFFIX).toBe('.json');

        expect(normalizeCharacterStateNamespace('  My:Namespace/Test!  ')).toBe('my_namespace_test_');
        expect(normalizeCharacterStateNamespace('   ')).toBe('');
        expect(normalizeCharacterStateNamespace(null)).toBe('');

        const maxNs = 'A'.repeat(96);
        expect(normalizeCharacterStateNamespace(maxNs)).toBe('a'.repeat(96));
        const longNs = 'A'.repeat(120);
        expect(() => normalizeCharacterStateNamespace(longNs)).toThrow(CharacterValidationError);

        expect(getCharacterStateSidecarPath(charPath, 'My-Plugin.v1')).toBe(
            path.join(path.dirname(charPath), 'Keeper.state.my-plugin.v1.json'),
        );
        expect(getCharacterStateSidecarPath(charPath, '   ')).toBe('');
    });

    test('readCharacterStateSidecar returns null when missing and throws on invalid JSON or array root', () => {
        expect(readCharacterStateSidecar(charPath, 'missing')).toBeNull();
        expect(() => readCharacterStateSidecar(charPath, '   ')).toThrow(CharacterValidationError);

        const badJsonPath = getCharacterStateSidecarPath(charPath, 'corrupt');
        fs.writeFileSync(badJsonPath, '{not valid json', 'utf8');
        expect(() => readCharacterStateSidecar(charPath, 'corrupt')).toThrow('contains invalid JSON');

        const arrayRootPath = getCharacterStateSidecarPath(charPath, 'array_root');
        fs.writeFileSync(arrayRootPath, '[1, 2, 3]', 'utf8');
        expect(() => readCharacterStateSidecar(charPath, 'array_root')).toThrow('must contain a JSON object');
    });

    test('writeCharacterStateSidecar validates inputs and writes state atomically', () => {
        expect(() => writeCharacterStateSidecar(charPath, '   ', { a: 1 })).toThrow(CharacterValidationError);
        expect(() => writeCharacterStateSidecar(charPath, 'ns', null)).toThrow(CharacterValidationError);
        expect(() => writeCharacterStateSidecar(charPath, 'ns', [1, 2])).toThrow(CharacterValidationError);
        expect(() => writeCharacterStateSidecar(charPath, 'ns', 'scalar')).toThrow(CharacterValidationError);

        const nestedCharPath = path.join(tempDir, 'nested', 'dir', 'Hero.png');
        writeCharacterStateSidecar(nestedCharPath, 'QuestLog', { active: ['q1'], step: 2 });
        expect(readCharacterStateSidecar(nestedCharPath, 'QuestLog')).toEqual({ active: ['q1'], step: 2 });
    });

    test('patchCharacterStateSidecar seeds empty state, applies patches, and propagates patch errors', () => {
        expect(() => patchCharacterStateSidecar(charPath, '  ', [{ op: 'add', path: '/a', value: 1 }]))
            .toThrow(CharacterValidationError);
        expect(() => patchCharacterStateSidecar(charPath, 'tracker', []))
            .toThrow(CharacterValidationError);
        expect(() => patchCharacterStateSidecar(charPath, 'tracker', null))
            .toThrow(CharacterValidationError);

        const first = patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'add', path: '/count', value: 1 },
            { op: 'add', path: '/nested/ok', value: true },
        ]);
        expect(first).toEqual({
            applied: 2,
            created: true,
            state: { count: 1, nested: { ok: true } },
        });
        expect(readCharacterStateSidecar(charPath, 'tracker')).toEqual({ count: 1, nested: { ok: true } });

        const second = patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'test', path: '/count', value: 1 },
            { op: 'replace', path: '/count', value: 2 },
        ]);
        expect(second).toEqual({
            applied: 2,
            created: false,
            state: { count: 2, nested: { ok: true } },
        });

        expect(() => patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'move', path: '/a', from: '/count' },
        ])).toThrow(UnsupportedPatchOpError);

        expect(() => patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'replace', path: '', value: [1, 2, 3] },
        ])).toThrow(UnsupportedPatchOpError);

        expect(() => patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'replace', path: '/missing/child', value: 9 },
        ])).toThrow(PatchMissingParentError);

        expect(() => patchCharacterStateSidecar(charPath, 'tracker', [
            { op: 'test', path: '/count', value: 999 },
            { op: 'replace', path: '/count', value: 3 },
        ])).toThrow(PatchTestFailedError);

        // Failed patches must leave persisted state unchanged
        expect(readCharacterStateSidecar(charPath, 'tracker')).toEqual({ count: 2, nested: { ok: true } });
    });

    test('deleteCharacterStateSidecar validates namespace and returns existence status', () => {
        expect(() => deleteCharacterStateSidecar(charPath, '')).toThrow(CharacterValidationError);
        expect(deleteCharacterStateSidecar(charPath, 'alpha')).toBe(false);

        writeCharacterStateSidecar(charPath, 'alpha', { ready: true });
        expect(deleteCharacterStateSidecar(charPath, 'alpha')).toBe(true);
        expect(readCharacterStateSidecar(charPath, 'alpha')).toBeNull();
        expect(deleteCharacterStateSidecar(charPath, 'alpha')).toBe(false);
    });

    test('enumerates, reads, and renames all sidecars while guarding collisions', () => {
        const siblingPath = path.join(path.dirname(charPath), 'Sibling.png');
        fs.writeFileSync(siblingPath, Buffer.from('sibling'));
        writeCharacterStateSidecar(siblingPath, 'keep', { sibling: true });

        writeCharacterStateSidecar(charPath, 'alpha', { a: 1 });
        writeCharacterStateSidecar(charPath, 'beta', { b: 2 });
        fs.writeFileSync(getCharacterStateSidecarPath(charPath, 'bad_arr'), '[1, 2]', 'utf8');
        fs.writeFileSync(getCharacterStateSidecarPath(charPath, 'bad_json'), '{broken', 'utf8');

        const paths = getAllCharacterStateSidecarPaths(charPath);
        expect(paths).toHaveLength(4);

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const snapshotStates = readAllCharacterStateSidecars(charPath);
        expect(snapshotStates).toEqual([
            { namespace: 'alpha', data: { a: 1 } },
            { namespace: 'beta', data: { b: 2 } },
        ]);
        expect(warnSpy).toHaveBeenCalledTimes(2);

        const targetPath = path.join(path.dirname(charPath), 'Renamed.png');
        fs.writeFileSync(targetPath, Buffer.from('renamed'));
        renameAllCharacterStateSidecars(charPath, targetPath);

        expect(getAllCharacterStateSidecarPaths(charPath)).toEqual([]);
        expect(readCharacterStateSidecar(targetPath, 'alpha')).toEqual({ a: 1 });
        expect(readCharacterStateSidecar(targetPath, 'beta')).toEqual({ b: 2 });

        // Collision check must throw without deleting source sidecars
        writeCharacterStateSidecar(charPath, 'alpha', { conflict: true });
        expect(() => renameAllCharacterStateSidecars(charPath, targetPath)).toThrow('collision');
        expect(readCharacterStateSidecar(charPath, 'alpha')).toEqual({ conflict: true });
        expect(readCharacterStateSidecar(targetPath, 'alpha')).toEqual({ a: 1 });
        expect(fs.existsSync(targetPath)).toBe(true);
        expect(readCharacterStateSidecar(siblingPath, 'keep')).toEqual({ sibling: true });
    });
});
