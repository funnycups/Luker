// SPDX-License-Identifier: AGPL-3.0-or-later
import path from 'node:path';

import { describe, expect, test } from '@jest/globals';

import * as constants from '../src/constants.js';
import * as users from '../src/users.js';

describe('getMigrationBackupDirectory', () => {
    // Order matters: this case runs before the setter below mutates the
    // module-level PUBLIC_DIRECTORIES.backups.
    test('defaults to the relative backups directory under the server directory', () => {
        expect(users.getMigrationBackupDirectory(new Date('2026-10-19')))
            .toBe(path.join('backups/', '_migration', '2026-10-19'));
    });

    test('keeps an absolute backups directory absolute instead of prefixing the cwd', () => {
        constants.setBackupsDirectory('/abs/backups');
        const backupDirectory = users.getMigrationBackupDirectory(new Date('2026-10-19'));
        expect(backupDirectory).toBe(path.join('/abs/backups', '_migration', '2026-10-19'));
        expect(backupDirectory.startsWith(process.cwd())).toBe(false);
    });
});
