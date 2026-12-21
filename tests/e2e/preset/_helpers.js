// Local test helpers for the preset/iterstudio batches.
//
//   - selectPresetByName / selectPresetByValue / selectPresetByOrigin:
//     open the AI Response Configuration drawer if closed, click the
//     rendered `.luker-select-trigger` on `#settings_preset_openai`, and
//     click the matching `.luker-select-option` row via real Playwright
//     gestures.
//   - savePresetAsViaButton: open the AI Response Configuration drawer
//     (if closed) and click the Save-preset-as icon (#new_oai_preset)
//     via a real Playwright gesture.
//   - setCounterInput: write to the slider/counter input so canonical
//     input handlers fire.
//   - openAiResponseConfigDrawer: open the AI Response Configuration
//     drawer when it is closed.
//   - normalizeIterStudioSettings: rewrite settings.json to clear any
//     legacy plugin iteration AI keys, Workbench AI overrides, and
//     global auxiliary AI bindings so iter-studio LLM requests stay on
//     the mock backend.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { selectDropdownOption, selectLukerOption } from '../_lib/page.js';

export function normalizeIterStudioSettings(dataRoot) {
    const sp = resolve(dataRoot, 'default-user', 'settings.json');
    const s = JSON.parse(readFileSync(sp, 'utf8'));
    s.oai_settings = s.oai_settings || {};
    s.oai_settings.preset_settings_openai = 'Default';
    s.oai_settings.stream_openai = false;
    for (const key of ['orchestrator', 'memory_graph']) {
        if (s.extension_settings?.[key]) {
            delete s.extension_settings[key].requestLlmPresetName;
            delete s.extension_settings[key].requestApiPresetName;
        }
    }
    if (s.extension_settings?.workbench && typeof s.extension_settings.workbench === 'object') {
        s.extension_settings.workbench.ai = {};
    }
    if (s.extension_settings?.connectionManager && typeof s.extension_settings.connectionManager === 'object') {
        s.extension_settings.connectionManager.auxiliaryProfile = '';
        s.extension_settings.connectionManager.auxiliaryPreset = '';
    }
    writeFileSync(sp, JSON.stringify(s, null, 4));
}

/**
 * Ensure the AI Response Configuration drawer (`#leftNavDrawerIcon`) is
 * open before interacting with its contents.
 */
export async function ensureOaiDrawerOpen(page) {
    const drawer = page.locator('#leftNavDrawerIcon');
    if (await drawer.evaluate(el => el.classList.contains('closedIcon'))) {
        await drawer.click();
        await page.waitForFunction(() => document.querySelector('#leftNavDrawerIcon')?.classList.contains('openIcon'), { timeout: 5000 });
    }
}

async function closeOaiDrawerIfOpen(page) {
    const drawer = page.locator('#leftNavDrawerIcon');
    if (await drawer.evaluate(el => el.classList.contains('openIcon')).catch(() => false)) {
        await drawer.click();
        await page.waitForFunction(() => document.querySelector('#leftNavDrawerIcon')?.classList.contains('closedIcon'), { timeout: 5000 });
    }
}

async function withOaiDrawerOpen(page, action) {
    const wasClosed = await page.locator('#leftNavDrawerIcon')
        .evaluate(el => el.classList.contains('closedIcon'))
        .catch(() => true);
    if (wasClosed) {
        await ensureOaiDrawerOpen(page);
    }
    try {
        return await action();
    } finally {
        if (wasClosed) {
            await closeOaiDrawerIfOpen(page);
        }
    }
}

export async function selectPresetByValue(page, optionValue, { timeoutMs = 10_000 } = {}) {
    const strVal = String(optionValue ?? '');
    await withOaiDrawerOpen(page, async () => {
        const select = page.locator('#settings_preset_openai');
        await page.waitForFunction((val) => {
            const sel = document.querySelector('#settings_preset_openai');
            return Boolean(sel) && Array.from(sel.options).some(o => String(o.value ?? '') === val);
        }, strVal, { timeout: timeoutMs });
        await selectDropdownOption(page, select, { value: strVal }, { timeoutMs });
    });
    await page.waitForFunction((val) => {
        const sel = document.querySelector('#settings_preset_openai');
        return String(sel?.value ?? '') === val;
    }, strVal, { timeout: timeoutMs });
}

export async function selectPresetByOrigin(page, name, origin, { timeoutMs = 10_000 } = {}) {
    const targetName = String(name ?? '').trim();
    const optionValue = await page.evaluate(({ target, wantOrigin }) => {
        const sel = document.querySelector('#settings_preset_openai');
        if (!sel) throw new Error('settings_preset_openai not found');
        const match = Array.from(sel.options).find((el) => {
            if (String(el.textContent ?? '').trim() !== target) return false;
            const isCardBound = String(el.value ?? '').startsWith('__luker_card__::');
            if (wantOrigin === 'card') return isCardBound;
            if (wantOrigin === 'global') return !isCardBound;
            return true;
        });
        if (!match) throw new Error(`preset option not found: ${target} (origin=${wantOrigin ?? 'any'})`);
        return String(match.value ?? '');
    }, { target: targetName, wantOrigin: origin });

    await selectPresetByValue(page, optionValue, { timeoutMs });

    if (origin === 'card') {
        await page.waitForFunction((target) => {
            const v = String(document.querySelector('#settings_preset_openai')?.value ?? '');
            return v.startsWith('__luker_card__::') && v.includes(encodeURIComponent(target));
        }, targetName, { timeout: timeoutMs });
    } else if (origin === 'global') {
        await page.waitForFunction((target) => {
            const ctx = window.Luker?.getContext?.();
            const sel = document.querySelector('#settings_preset_openai');
            const selected = sel?.selectedOptions?.[0];
            return ctx?.chatCompletionSettings?.preset_settings_openai === target
                && Boolean(selected)
                && !String(sel.value ?? '').startsWith('__luker_card__::')
                && String(selected.textContent ?? '').trim() === target;
        }, targetName, { timeout: timeoutMs });
    } else {
        await page.waitForFunction((target) => {
            const ctx = window.Luker?.getContext?.();
            const sel = document.querySelector('#settings_preset_openai');
            const v = String(sel?.value ?? '');
            return ctx?.chatCompletionSettings?.preset_settings_openai === target
                || (v.startsWith('__luker_card__::') && v.includes(encodeURIComponent(target)));
        }, targetName, { timeout: timeoutMs });
    }
}

export async function selectPresetByName(page, name, { timeoutMs = 10_000, discardUnsaved = false } = {}) {
    await withOaiDrawerOpen(page, async () => {
        const select = page.locator('#settings_preset_openai');
        const optionValue = await page.evaluate((target) => {
            const sel = document.querySelector('#settings_preset_openai');
            if (!sel) throw new Error('settings_preset_openai not found');
            const opt = Array.from(sel.options).find(el => el.textContent === target || el.textContent.trim() === target);
            if (!opt) throw new Error(`preset option not found: ${target}`);
            return String(opt.value ?? '');
        }, name);
        const isEnhanced = await select.evaluate(el => Boolean(el.closest('.luker-select')));
        if (isEnhanced) {
            await selectLukerOption(page, select, { value: optionValue }, { timeoutMs });
        } else {
            await selectDropdownOption(page, select, { value: optionValue }, { timeoutMs });
        }
        if (discardUnsaved) {
            const discardBtn = page
                .locator('dialog.popup[open]')
                .getByRole('button', { name: /Discard and switch preset|放弃并切换预设|放棄並切換預設/i });
            await discardBtn.waitFor({ state: 'visible', timeout: 5_000 });
            await discardBtn.click();
        }
    });
    await page.waitForFunction((target) => {
        const ctx = window.Luker?.getContext?.();
        const v = String(document.querySelector('#settings_preset_openai')?.value ?? '');
        return ctx?.chatCompletionSettings?.preset_settings_openai === target
            || (v.startsWith('__luker_card__::') && v.includes(encodeURIComponent(target)));
    }, name, { timeout: timeoutMs });
}

export async function savePresetAsViaButton(page, name) {
    await ensureOaiDrawerOpen(page);
    await page.locator('#new_oai_preset').click();
    const popup = page.locator('.popup:visible').last();
    await popup.waitFor({ state: 'visible', timeout: 5000 });
    const input = popup.locator('input[type="text"], textarea').first();
    await input.waitFor({ state: 'visible', timeout: 5000 });
    await input.fill(name);
    await popup.locator('.popup-button-ok').first().click();
    await popup.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
    await page.waitForFunction((n) => Array.from(document.querySelectorAll('#settings_preset_openai option')).some(o => o.textContent === n), name, { timeout: 10_000 });
    await page.waitForFunction((n) => {
        const ctx = window.Luker?.getContext?.();
        return ctx?.chatCompletionSettings?.preset_settings_openai === n;
    }, name, { timeout: 10_000 });
}

export async function setCounterInput(page, selector, value) {
    const sliderId = selector.replace(/_counter_/, '_').replace(/^#/, '');
    await page.evaluate(({ counterSel, sliderId, v }) => {
        const counter = document.querySelector(counterSel);
        if (counter) {
            counter.value = String(v);
            counter.dispatchEvent(new Event('input', { bubbles: true }));
            counter.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const $slider = window.jQuery?.(`#${sliderId}`);
        if ($slider?.length) {
            $slider.val(String(v)).trigger('input').trigger('change');
        }
    }, { counterSel: selector, sliderId, v: value });
    await page.waitForTimeout(150);
}

async function ensureRightDrawerClosed(page) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const isOpen = await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            return i && i.classList.contains('openIcon');
        });
        if (!isOpen) return;
        await page.evaluate(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            const toggle = i?.closest('.drawer-toggle') || i;
            toggle?.click();
        });
        await page.waitForTimeout(300);
    }
}

export async function selectCharacterManagementAction(page, optionId, { timeoutMs = 5000 } = {}) {
    const drawer = page.locator('#rightNavDrawerIcon');
    const drawerClosed = await drawer.evaluate(el => el.classList.contains('closedIcon')).catch(() => true);
    if (drawerClosed) await drawer.click();
    const dropdown = page.locator('#char-management-dropdown');
    if (!(await dropdown.isVisible().catch(() => false))) {
        const tab = page.locator('#rm_button_selected_ch');
        if (await tab.isVisible().catch(() => false)) {
            await tab.click();
        }
    }
    await page.waitForFunction(() => {
        const sel = document.querySelector('#char-management-dropdown');
        return Boolean(sel) && sel.selectedIndex === 0;
    }, { timeout: timeoutMs });
    await selectDropdownOption(page, dropdown, { optionId }, { timeoutMs });
}

export async function bindCurrentPresetToCharacter(page) {
    await selectCharacterManagementAction(page, 'bind_character_chat_completion_preset');
    const popup = page.locator('dialog.popup[open]').last();
    await popup.waitFor({ state: 'visible', timeout: 5000 });
    await popup.locator('.popup-button-ok').last().click();
    await page.waitForFunction(() => {
        const all = document.querySelectorAll('.popup');
        return Array.from(all).every(p => {
            const isOpenDialog = p.tagName === 'DIALOG' && p.hasAttribute('open');
            const style = window.getComputedStyle(p);
            const visible = style.display !== 'none' && style.visibility !== 'hidden';
            return !(isOpenDialog || visible);
        });
    }, { timeout: 5000 }).catch(() => {});
    await page.evaluate(() => {
        const btn = document.querySelector('#rm_button_characters');
        if (btn) btn.click();
    });
    await page.locator('#rm_print_characters_block').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    await ensureRightDrawerClosed(page);
}

/**
 * Open the AI Response Configuration drawer (#left-nav-panel) if it is closed.
 */
export async function openAiResponseConfigDrawer(page) {
    const block = page.locator('#left-nav-panel');
    const isOpen = await block.evaluate(el => el.classList.contains('openDrawer'));
    if (isOpen) return;
    await page.locator('#leftNavDrawerIcon').click();
    await block.waitFor({ state: 'visible', timeout: 5000 });
}
