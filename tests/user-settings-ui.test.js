// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from '@jest/globals';
import {
    DEFAULT_USER_SETTINGS_CATEGORY,
    USER_SETTINGS_CATEGORIES,
    resolveUserSettingsDocsUrl,
} from '../public/scripts/lib/user-settings-ui-core.js';

describe('user-settings-ui-core pure helpers', () => {
    it('exports the canonical category order and default', () => {
        expect(USER_SETTINGS_CATEGORIES).toEqual([
            'appearance',
            'chat',
            'notifications',
            'characters',
            'advanced',
        ]);
        expect(DEFAULT_USER_SETTINGS_CATEGORY).toBe('appearance');
    });

    it('resolves localized docs URLs across zh-CN, zh-TW/zh-HK, and fallback English', () => {
        expect(resolveUserSettingsDocsUrl('zh-cn')).toBe('https://luker.cups.moe/zh-CN/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('zh-tw')).toBe('https://luker.cups.moe/zh-TW/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('zh-HK')).toBe('https://luker.cups.moe/zh-TW/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('en')).toBe('https://luker.cups.moe/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl('')).toBe('https://luker.cups.moe/features/user-settings-additions.html');
        expect(resolveUserSettingsDocsUrl(null)).toBe('https://luker.cups.moe/features/user-settings-additions.html');
    });
});
