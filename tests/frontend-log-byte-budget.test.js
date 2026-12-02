// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, test, expect, beforeEach } from '@jest/globals';
import {
    FRONTEND_LOG_BYTE_BUDGET_BYTES,
    clearFrontendLogs,
    getFrontendLogsSnapshot,
    installFrontendLogCapture,
} from '../public/scripts/frontend-log-manager.js';

describe('frontend-log-manager byte budget', () => {
    beforeEach(() => {
        if (!globalThis.window) {
            globalThis.window = {
                location: { href: 'http://127.0.0.1:8000/', origin: 'http://127.0.0.1:8000' },
                addEventListener: () => {},
            };
        }
        installFrontendLogCapture();
        clearFrontendLogs();
    });

    test('evicts oldest oversized entries once the byte budget is exceeded', () => {
        // Each ASCII char counts as 2 bytes (UTF-16 worst case), so a 3M-char string is ~6 MB.
        const chunk = 'x'.repeat(3 * 1024 * 1024);
        for (let i = 0; i < 6; i++) {
            console.log(`entry-${i}`, chunk);
        }

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries.length).toBeLessThan(6);
        expect(entries.length).toBeGreaterThanOrEqual(1);
        expect(entries[entries.length - 1].message.startsWith('entry-5 ')).toBe(true);
        const retainedChars = entries.reduce((sum, e) => sum + e.message.length, 0);
        expect(retainedChars * 2).toBeLessThanOrEqual(FRONTEND_LOG_BYTE_BUDGET_BYTES);
    });

    test('preserves the newest entry even when a single entry exceeds the whole budget', () => {
        console.log('earlier-entry', 'small');
        const huge = 'y'.repeat(Math.ceil(FRONTEND_LOG_BYTE_BUDGET_BYTES / 2) + 1024);
        console.log('giant-entry', huge);

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries).toHaveLength(1);
        expect(entries[0].message.startsWith('giant-entry ')).toBe(true);
    });

    test('clearFrontendLogs resets byte accounting so subsequent small logs are retained', () => {
        const chunk = 'z'.repeat(3 * 1024 * 1024);
        for (let i = 0; i < 4; i++) {
            console.log(`fill-${i}`, chunk);
        }
        clearFrontendLogs();

        console.log('fresh-1');
        console.log('fresh-2');

        const { entries } = getFrontendLogsSnapshot({ limit: Infinity });
        expect(entries.map((e) => e.message)).toEqual(['fresh-1', 'fresh-2']);
    });
});
