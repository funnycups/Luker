// SPDX-License-Identifier: AGPL-3.0-or-later
// Real-click Playwright helpers for Luker's unified `.luker-gpselect` widget.
// Always drives visible trigger + floating panel controls (no hidden-select bypass).

import { expect } from '@playwright/test';

function escapeRegExp(text) {
    return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeCssAttr(value) {
    return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Resolve the visible `.luker-gpselect-trigger` button from either the backing
 * `<select>` locator or the `.luker-gpselect` wrapper locator.
 */
export function getGroupedPresetTrigger(selectOrWrapperLocator) {
    return selectOrWrapperLocator
        .locator('xpath=ancestor-or-self::div[contains(concat(" ", normalize-space(@class), " "), " luker-gpselect ")][1]')
        .locator(':scope > button.luker-gpselect-trigger');
}

/**
 * Select an option in a grouped preset selector via real user clicks.
 * Accepts a string value, `{ value }`, or `{ label }`.
 * Automatically searches inside the open panel if the target lives inside a collapsed group.
 */
export async function selectGroupedPresetOption(page, selectOrWrapperLocator, target, { timeoutMs = 10_000 } = {}) {
    const trigger = getGroupedPresetTrigger(selectOrWrapperLocator);
    await expect(trigger).toBeVisible({ timeout: timeoutMs });
    await trigger.click();

    const panel = page.locator('.luker-gpselect-panel').last();
    await expect(panel).toBeVisible({ timeout: timeoutMs });

    const byLabel = Boolean(target && typeof target === 'object' && target.label !== undefined);
    const wantedLabel = byLabel ? String(target.label) : '';
    const wantedValue = byLabel ? '' : String((target && typeof target === 'object') ? (target.value ?? '') : (target ?? ''));

    const optionLocator = () => (byLabel
        ? panel.locator('.luker-gpselect-option').filter({
            has: page.locator('.luker-gpselect-option__label', { hasText: new RegExp(`^${escapeRegExp(wantedLabel)}$`) }),
        }).first()
        : panel.locator(`.luker-gpselect-option[data-value="${escapeCssAttr(wantedValue)}"]`).first());

    let opt = optionLocator();
    if ((await opt.count()) === 0) {
        const searchTerm = byLabel ? wantedLabel : wantedValue;
        if (searchTerm) {
            const search = panel.locator('.luker-gpselect-search__input');
            await expect(search).toBeVisible({ timeout: timeoutMs });
            await search.fill(searchTerm);
            opt = optionLocator();
        }
    }

    await expect(opt).toBeVisible({ timeout: timeoutMs });
    await opt.click();
    await expect(page.locator('.luker-gpselect-panel')).toHaveCount(0, { timeout: timeoutMs });
}
