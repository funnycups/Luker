import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import storage from 'node-persist';

import { getAdminSettings, saveAdminSettings } from '../src/admin-settings.js';
import {
    DEFAULT_ONBOARDING_RING,
    VALID_UPDATE_RINGS,
    getUpdateRing,
    getUpdateSettings,
    normalizeUpdateRing,
    saveUpdateRing,
} from '../src/update-settings.js';

describe('update-settings instance-local ring persistence', () => {
    let tempDir;

    beforeEach(async () => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-update-settings-'));
        await storage.init({
            dir: tempDir,
            ttl: false,
            expiredInterval: 0,
        });
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('exports expected constants and normalizes valid/invalid rings', () => {
        expect(Object.isFrozen(VALID_UPDATE_RINGS)).toBe(true);
        expect(VALID_UPDATE_RINGS).toEqual(['release', 'prerelease', 'dev']);
        expect(DEFAULT_ONBOARDING_RING).toBe('prerelease');

        expect(normalizeUpdateRing('  RELEASE ')).toBe('release');
        expect(normalizeUpdateRing('PreRelease')).toBe('prerelease');
        expect(normalizeUpdateRing('dev')).toBe('dev');
        expect(normalizeUpdateRing('')).toBeNull();
        expect(normalizeUpdateRing('beta')).toBeNull();
        expect(normalizeUpdateRing(null)).toBeNull();
        expect(normalizeUpdateRing(123)).toBeNull();
    });

    test('returns ring: null when unset without persisting a default', async () => {
        const settings = await getUpdateSettings();
        const ring = await getUpdateRing();

        expect(settings).toEqual({ ring: null, updatedAt: null });
        expect(ring).toBeNull();
        expect(await storage.getItem('luker:update-settings:v1')).toBeUndefined();
    });

    test('round-trips release, prerelease, and dev via saveUpdateRing and getUpdateRing', async () => {
        for (const ring of ['release', 'prerelease', 'dev']) {
            const saved = await saveUpdateRing(ring);
            expect(saved.ring).toBe(ring);
            expect(typeof saved.updatedAt).toBe('number');
            expect(Number.isFinite(saved.updatedAt)).toBe(true);

            expect(await getUpdateRing()).toBe(ring);
            expect(await getUpdateSettings()).toEqual(saved);
        }
    });

    test('rejects invalid ring values (null, "", "beta", 123) by throwing', async () => {
        for (const invalid of [null, '', 'beta', 123]) {
            await expect(saveUpdateRing(invalid)).rejects.toThrow();
        }
        expect(await storage.getItem('luker:update-settings:v1')).toBeUndefined();
    });

    test('remains untouched after saveAdminSettings writes luker:admin-settings:v1', async () => {
        const savedRing = await saveUpdateRing('dev');

        await saveAdminSettings({
            accountRegistration: { enabled: true },
        });

        const admin = await getAdminSettings();
        expect(admin.accountRegistration.enabled).toBe(true);
        expect(await getUpdateRing()).toBe('dev');
        expect(await getUpdateSettings()).toEqual(savedRing);
    });
});
