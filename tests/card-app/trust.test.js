// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    allowCardApp,
    isCardAppAllowed,
    normalizeCardAppKey,
    renameCardAppAllowance,
    revokeCardAppAllowance,
    sanitizeAllowedCardApps,
} from '../../public/scripts/extensions/card-app/trust.js';
import {
    ensureCardAppSettingsLightweight,
    migrateLegacyCardAppSlotsLightweight,
} from '../../public/scripts/extensions/card-app/settings-defaults.js';

describe('CardApp per-character allowance store', () => {
    test('normalizes charId and avatar filenames consistently and deduplicates sorted allowedApps', () => {
        expect(normalizeCardAppKey('Alice.png')).toBe('Alice');
        expect(normalizeCardAppKey('  Alice.PNG  ')).toBe('Alice');
        expect(normalizeCardAppKey('Alice')).toBe('Alice');
        expect(normalizeCardAppKey('.png')).toBe('');
        expect(normalizeCardAppKey('   ')).toBe('');
        expect(normalizeCardAppKey(null)).toBe('');

        expect(sanitizeAllowedCardApps(['bob.png', 'Alice', '  Alice.png ', '', null, 'bob'])).toEqual([
            'Alice',
            'bob',
        ]);
    });

    test('allows, checks idempotently, renames across avatar changes, and revokes cleanly', () => {
        const settings = {};

        expect(isCardAppAllowed(settings, 'alice')).toBe(false);
        expect(isCardAppAllowed(null, 'alice')).toBe(false);
        expect(isCardAppAllowed(settings, 'toString')).toBe(false);

        expect(allowCardApp(settings, 'alice.png')).toBe(true);
        expect(settings.allowedApps).toEqual(['alice']);
        expect(isCardAppAllowed(settings, 'alice')).toBe(true);
        expect(isCardAppAllowed(settings, 'alice.png')).toBe(true);
        expect(isCardAppAllowed(settings, 'bob')).toBe(false);

        // Idempotent second call returns false without mutating array
        const prevRef = settings.allowedApps;
        expect(allowCardApp(settings, 'alice')).toBe(false);
        expect(settings.allowedApps).toBe(prevRef);

        // Renaming migrates allowance without losing trust
        expect(renameCardAppAllowance(settings, 'missing.png', 'other.png')).toBe(false);
        expect(renameCardAppAllowance(settings, 'alice.png', 'alice-v2.png')).toBe(true);
        expect(isCardAppAllowed(settings, 'alice')).toBe(false);
        expect(isCardAppAllowed(settings, 'alice-v2')).toBe(true);
        expect(settings.allowedApps).toEqual(['alice-v2']);

        // Revocation removes entry and reports whether anything was deleted
        expect(revokeCardAppAllowance(settings, 'bob')).toBe(false);
        expect(revokeCardAppAllowance(settings, 'alice-v2.png')).toBe(true);
        expect(revokeCardAppAllowance(settings, 'alice-v2')).toBe(false);
        expect(settings.allowedApps).toEqual([]);
    });

    test('rejects invalid inputs to allowCardApp explicitly', () => {
        expect(() => allowCardApp(null, 'alice')).toThrow(TypeError);
        expect(() => allowCardApp({}, '')).toThrow(/non-empty charId/i);
        expect(() => allowCardApp({}, '  .png  ')).toThrow(/non-empty charId/i);
    });

    test('ensureCardAppSettingsLightweight initializes a sorted allowedApps list and preserves existing entries', () => {
        const ext = {};
        const firstMig = migrateLegacyCardAppSlotsLightweight(ext);
        expect(firstMig.mutated).toBe(true);
        expect(ext.card_app.allowedApps).toEqual([]);

        allowCardApp(ext.card_app, 'alice.png');

        let saveCalls = 0;
        const ctx = {
            extensionSettings: ext,
            saveSettingsDebounced: () => { saveCalls += 1; },
        };
        const settings = ensureCardAppSettingsLightweight(ctx);
        expect(isCardAppAllowed(settings, 'alice')).toBe(true);
        expect(saveCalls).toBe(0);

        const legacyCtx = {
            extensionSettings: {
                card_app: {
                    toolCallRetryMax: 2,
                    autoApprove: false,
                    migratedFromLegacyCea: true,
                    allowedApps: ['bob.png', 'alice', 'bob'],
                },
            },
            saveSettingsDebounced: () => { saveCalls += 1; },
        };
        const normalized = ensureCardAppSettingsLightweight(legacyCtx);
        expect(normalized.allowedApps).toEqual(['alice', 'bob']);
        expect(saveCalls).toBe(1);
    });
});
