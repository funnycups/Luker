// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, test } from '@jest/globals';
import {
    buildBulkDeleteConfirmBody,
    createSelectionState,
    escapeHtmlText,
} from '../../public/scripts/lens-shared/select-actions.js';

describe('lens-shared select-actions helpers', () => {
    test('escapeHtmlText escapes all five HTML-significant characters and handles nullish input', () => {
        expect(escapeHtmlText(null)).toBe('');
        expect(escapeHtmlText(undefined)).toBe('');
        expect(escapeHtmlText('<img src="x" onerror=\'a&b\'>'))
            .toBe('&lt;img src=&quot;x&quot; onerror=&#39;a&amp;b&#39;&gt;');
    });

    test('buildBulkDeleteConfirmBody escapes each item and separates with <br>', () => {
        expect(buildBulkDeleteConfirmBody(['Alpha', '<b>Beta</b>'])).toBe('· Alpha<br>· &lt;b&gt;Beta&lt;/b&gt;');
        expect(buildBulkDeleteConfirmBody(null)).toBe('');
    });

    test('createSelectionState normalizes numeric and string values across operations', () => {
        const state = createSelectionState();
        expect(state.size()).toBe(0);
        expect(state.toggle(1)).toBe(true);
        expect(state.has('1')).toBe(true);
        expect(state.has(1)).toBe(true);
        expect(state.toggle('1')).toBe(false);
        expect(state.size()).toBe(0);

        state.add([1, '2', '2']);
        expect(state.values()).toEqual(['1', '2']);
        state.remove(['1']);
        expect(state.values()).toEqual(['2']);
        state.clear();
        expect(state.size()).toBe(0);
    });
});
