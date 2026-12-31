// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, test, expect } from '@jest/globals';
import {
    cardAppFileEditPath,
    encodeCardAppFilePath,
    parseCardAppFilePath,
} from '../../public/scripts/extensions/card-app/studio/file-path.js';

describe('CardApp Studio file-path codec', () => {
    test('roundtrips JSON-quoted bracket paths and rejects malformed bracket paths', () => {
        const encoded = cardAppFileEditPath('views/hero "quoted".js');
        expect(parseCardAppFilePath(encoded)).toBe('views/hero "quoted".js');
        expect(parseCardAppFilePath('plain/file.js')).toBe('plain/file.js');
        expect(() => parseCardAppFilePath('files[unquoted.js]')).toThrow();
        expect(() => parseCardAppFilePath('files[123]')).toThrow('Invalid CardApp file edit path');
    });

    test('encodes subdirectory path segments individually while preserving slash separators', () => {
        expect(encodeCardAppFilePath('views/sub dir/hero #1.js')).toBe('views/sub%20dir/hero%20%231.js');
        expect(encodeCardAppFilePath('index.js')).toBe('index.js');
    });
});
