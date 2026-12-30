// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from '@jest/globals';
import { resolveUserSettingsDocsUrl } from '../public/scripts/lib/user-settings-ui-core.js';

describe('user-settings-ui-core pure helpers', () => {
    it('resolves localized docs URLs across zh-CN, zh-TW/zh-HK, and fallback English', () => {
        expect(resolveUserSettingsDocsUrl('zh-cn')).toBe('https://luker.cups.moe/zh-CN/core/settings/user-settings.html');
        expect(resolveUserSettingsDocsUrl('zh-tw')).toBe('https://luker.cups.moe/zh-TW/core/settings/user-settings.html');
        expect(resolveUserSettingsDocsUrl('zh-HK')).toBe('https://luker.cups.moe/zh-TW/core/settings/user-settings.html');
        expect(resolveUserSettingsDocsUrl('en')).toBe('https://luker.cups.moe/core/settings/user-settings.html');
        expect(resolveUserSettingsDocsUrl('')).toBe('https://luker.cups.moe/core/settings/user-settings.html');
        expect(resolveUserSettingsDocsUrl(null)).toBe('https://luker.cups.moe/core/settings/user-settings.html');
    });
});
