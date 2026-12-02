import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from '@jest/globals';

import { SETTINGS_ONBOARDING_IDS } from '../public/scripts/lib/settings-onboarding-state.js';
import { materializeSeed } from './harness/seed.js';

const tempDirs = [];

function makeTestScope() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-seed-test-'));
    tempDirs.push(base);
    let idx = 0;
    return {
        async directory(label) {
            idx += 1;
            const dir = path.join(base, `${idx}-${String(label).replace(/[^a-z0-9_-]/gi, '-')}`);
            fs.mkdirSync(dir, { recursive: true });
            return { path: dir };
        },
        async verifyDirectory(owner) {
            return owner;
        },
    };
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('materializeSeed onboarding defaults (Final Fix #3)', () => {
    test('seeds luker_onboarding_completed when firstRun is explicitly false and onboarding IDs are omitted', async () => {
        const scope = makeTestScope();
        const seeded = await materializeSeed(scope, {
            settingsOverrides: { firstRun: false, power_user: { auto_connect: false } },
        });
        const settings = JSON.parse(fs.readFileSync(path.join(seeded.dataRoot, 'default-user/settings.json'), 'utf8'));
        expect(settings.firstRun).toBe(false);
        expect(settings.power_user.luker_onboarding_completed).toEqual([...SETTINGS_ONBOARDING_IDS.ALL_V1_IDS]);
    });

    test('preserves explicit empty luker_onboarding_completed or firstRun: true', async () => {
        const scope = makeTestScope();
        const explicitEmpty = await materializeSeed(scope, {
            settingsOverrides: { firstRun: false, power_user: { luker_onboarding_completed: [] } },
        });
        const s1 = JSON.parse(fs.readFileSync(path.join(explicitEmpty.dataRoot, 'default-user/settings.json'), 'utf8'));
        expect(s1.power_user.luker_onboarding_completed).toEqual([]);

        const firstRunSeed = await materializeSeed(scope, {
            settingsOverrides: { firstRun: true },
        });
        const s2 = JSON.parse(fs.readFileSync(path.join(firstRunSeed.dataRoot, 'default-user/settings.json'), 'utf8'));
        expect(s2.power_user.luker_onboarding_completed).toBeUndefined();
    });
});
