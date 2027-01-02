// Page interaction primitives for tests/e2e/**.
//
// Design principle (per audit response): every "act" in an e2e test should
// be a real user gesture against a real DOM element. The legacy helpers in
// this file routed sends through slash commands and routed edits through
// direct ctx.chat mutation — that gave us tests that pass when the visible
// buttons are deleted. The current iteration drives:
//   - send: fill #send_textarea + click #send_but (no fallback)
//   - edit: click .mes_edit, edit the contenteditable .mes_text, click .mes_edit_done
//   - delete: click .mes_edit then .mes_edit_delete, accept the confirm popup
//   - swipe: click .swipe_right / .swipe_left on the last bubble
//   - continue / regenerate: open the options dropdown, click #option_continue / #option_regenerate
//   - abort: click #mes_stop
//   - DOM assertions read .mes[mesid].mes_text innerText, .swipes-counter, etc.
//
// Programmatic shortcuts are restricted to tests exercising non-UI server invariants.
// are exposed for the few places where the test cares about a server-side
// invariant (rate-limit, queueing, persistence under load) rather than the
// UI. They are NOT the default and must be named explicitly.

import { expect } from '@playwright/test';
import { accountWindow, openUserManagement, pageHead } from './account-window.js';

/**
 * Navigate to baseURL and wait for ST to leave the preloader. Clicks the
 * user-select gate if present, completes fresh-user onboarding through its
 * visible form, and waits for an auto-connect handshake when the fixture
 * enabled Auto-connect.
 */
export async function awaitMainUI(page, baseURL) {
    if (baseURL !== undefined) {
        if (typeof baseURL !== 'string' || !baseURL) {
            throw new Error(`awaitMainUI requires a valid baseURL (got ${String(baseURL)}; current page URL: ${page.url()})`);
        }
        await page.goto(baseURL);
    } else {
        await page.goto('/');
    }
    const gate = page.locator('#userList .userSelect:last-child');
    try {
        await gate.waitFor({ state: 'visible', timeout: 2000 });
        await gate.click();
    } catch { /* auto-login path */ }
    await page.waitForFunction(() => document.getElementById('preloader') === null && !!window.Luker?.getContext
        && performance.getEntriesByName('[init] complete').length > 0, null, { timeout: 60_000 });
    await completeOnboarding(page);
    const autoConnect = await page.evaluate(() => window.Luker.getContext().powerUserSettings?.auto_connect === true);
    if (autoConnect) await waitForConnected(page);
}

export async function reloadAndAwait(page, baseURL) {
    return awaitMainUI(page, baseURL);
}

/**
 * Wait until the app shows it is connected: #send_but un-hides once the
 * status check succeeds. Generation helpers call this before acting, as
 * a user waits for the connection before generating.
 */
export async function waitForConnected(page, { timeoutMs = 30_000 } = {}) {
    await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: timeoutMs });
}

/**
 * Connect to the active API the way a user does without auto-connect:
 * open API Connections from the plug icon, click the visible Connect
 * button, wait for the status check to finish and close the drawer.
 * Whether the check reaches a backend is left to the caller.
 */
export async function connectViaApiDrawer(page) {
    const plug = page.locator('#API-status-top');
    const apiBlock = page.locator('#rm_api_block');
    await plug.click();
    await expect(apiBlock).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
    const connect = apiBlock.locator('.api_button:visible').first();
    await connect.click();
    await expect(connect).not.toHaveClass(/\bdisabled\b/, { timeout: 30_000 });
    await plug.click();
    await expect(apiBlock).toHaveClass(/\bclosedDrawer\b/, { timeout: 5000 });
}

/**
 * Save an open welcome form and await its actual settings persistence.
 */
export async function completeOnboarding(page) {
    const welcome = page.locator('dialog.popup[open]', { has: page.locator('.onboarding') });
    if (!(await welcome.isVisible())) {
        // Onboarding is shown non-blocking after the init marker, so a fresh
        // data root can still open it a moment later. Wait before concluding
        // that this page has no welcome form.
        try {
            await welcome.waitFor({ state: 'visible', timeout: 1000 });
        } catch {
            return;
        }
    }
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings/save' && response.request().method() === 'POST');
    await welcome.locator('.popup-button-ok').click();
    await welcome.waitFor({ state: 'detached', timeout: 10_000 });
    if (!(await saved).ok()) throw new Error('Onboarding settings were not saved');
}

/**
 * Dismiss startup settings-onboarding (`so-dialog`) and Workbench Quick Setup
 * (`lw-onb-dialog:not(.so-dialog)`) modals and await persistence when Quick Setup
 * is dismissed on a fresh account.
 */
export async function dismissStartupOnboardingDialogs(page, { expectQuickSetup } = {}) {
    const shouldExpectQuickSetup = expectQuickSetup ?? await page.evaluate(() => {
        const completed = window.Luker?.getContext?.()?.powerUserSettings?.luker_onboarding_completed;
        return !Array.isArray(completed) || !completed.includes('workbench_quick_setup');
    });
    const quickSetupSelector = 'dialog.popup.lw-onb-dialog:not(.so-dialog)';
    if (shouldExpectQuickSetup) {
        const firstModal = page.locator(`dialog.popup.so-dialog, ${quickSetupSelector}`).first();
        await expect(firstModal).toBeVisible({ timeout: 30_000 });
    } else {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }

    for (let i = 0; i < 4; i += 1) {
        const coreDialog = page.locator('dialog.popup.so-dialog').first();
        const coreShown = await coreDialog.waitFor({
            state: 'visible',
            timeout: i === 0 && !shouldExpectQuickSetup ? 500 : 400,
        }).then(() => true, () => false);
        if (!coreShown) break;
        await coreDialog.locator('button.popup-btn.is-ghost').first().click();
        await coreDialog.waitFor({ state: 'detached', timeout: 10_000 });
    }

    const quickSetup = page.locator(quickSetupSelector).first();
    const quickSetupShown = shouldExpectQuickSetup
        ? (await expect(quickSetup).toBeVisible({ timeout: 20_000 }), true)
        : await quickSetup.isVisible().catch(() => false);
    if (quickSetupShown) {
        const onbSaved = page.waitForResponse(
            response => {
                const p = new URL(response.url()).pathname;
                return (p === '/api/settings/patch' || p === '/api/settings/save')
                    && response.request().method() === 'POST';
            },
            { timeout: 15_000 },
        );
        await quickSetup.locator('.lw-onb-foot button.popup-btn.is-ghost').click();
        await expect(page.locator(quickSetupSelector)).toHaveCount(0, { timeout: 10_000 });
        expect((await onbSaved).ok()).toBe(true);
    }
}

/**
 * Approve the CardApp per-character trust confirmation dialog via the visible
 * "Trust & Run" button and await persistence of `card_app.allowedApps`.
 */
export async function approveCardAppTrustPopup(page) {
    const dialog = page.locator('dialog.popup[open]', { has: page.locator('.card-app-trust-review') });
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    const saved = page.waitForResponse(
        response => {
            const pathname = new URL(response.url()).pathname;
            return (pathname === '/api/settings/patch' || pathname === '/api/settings/save')
                && response.request().method() === 'POST';
        },
        { timeout: 15_000 },
    );
    await dialog.locator('.popup-button-ok').click();
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
    expect((await saved).ok()).toBe(true);
}

export async function setDrawerState(drawer, open) {
    const content = drawer.locator('> .drawer-content');
    const icon = drawer.locator('> .drawer-toggle > .drawer-icon');
    const wanted = open ? /\bopenDrawer\b/ : /\bclosedDrawer\b/;
    if (await content.evaluate((element, open) => element.classList.contains(open ? 'closedDrawer' : 'openDrawer'), open)) {
        // The document mousedown consumer autocloses wrappers before their
        // click toggles them. Its explicit .drawer-icon target is exempt.
        await icon.and(drawer.page().locator(open ? '.closedIcon' : '.openIcon')).click();
    }
    await expect(content).toHaveClass(wanted, { timeout: 5000 });
    await expect(icon).toHaveClass(open ? /\bopenIcon\b/ : /\bclosedIcon\b/, { timeout: 5000 });
    if (open) {
        const handle = await content.elementHandle();
        if (handle) {
            try {
                await drawer.page().waitForFunction((el) => {
                    if (!el || !el.classList.contains('openDrawer')) return false;
                    const animations = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
                    return animations.every((anim) => anim.playState !== 'running');
                }, handle, { timeout: 5000 });
            } finally {
                await handle.dispose();
            }
        }
    }
}

export async function openExtensionsDrawer(page) {
    await setDrawerState(page.locator('#extensions-settings-button'), true);
}

/**
 * Close the Extensions drawer (or any open top-settings-holder drawer
 * other than the always-visible nav rails) if it's currently open.
 *
 * Several extension specs open #rm_extensions_block to configure a
 * sub-extension (regex, AN, translate, TTS …) and then send a real user
 * message. The opened drawer-content sits on top of #send_but and
 * intercepts pointer events ("from <div id="top-settings-holder">
 * subtree intercepts pointer events"). Close it via the standard
 * .drawer-toggle handler so subsequent gestures land on the composer.
 *
 * Use this AFTER reading any user-supplied inputs from the drawer (the
 * Author's Note textarea, etc.) and BEFORE calling
 * sendMessageAndAwaitReply.
 */
export async function closeExtensionsDrawer(page) {
    await setDrawerState(page.locator('#extensions-settings-button'), false);
}

/**
 * Close any top-settings drawer (under #top-settings-holder) that has
 * the openDrawer class. This is the broader sibling of
 * closeExtensionsDrawer — it covers cases where the spec opened
 * a different settings drawer (#left-nav-panel, etc.) and needs all of
 * them closed before clicking the chat composer.
 */
export async function closeAnyOpenTopSettingsDrawer(page) {
    const drawers = page.locator('#top-settings-holder .drawer');
    const openIndices = await drawers.evaluateAll(elements => elements.flatMap((el, idx) => {
        const content = el.querySelector(':scope > .drawer-content');
        return content && content.classList.contains('openDrawer') && !content.classList.contains('pinnedOpen')
            ? [idx]
            : [];
    }));
    for (const idx of openIndices) {
        await setDrawerState(drawers.nth(idx), false);
    }
}

export async function openInlineDrawer(page, hostId) {
    const host = page.locator(`#${hostId}`);
    await host.waitFor({ state: 'attached', timeout: 15_000 });
    // Most extension modules mount their HTML as `<div id="hostId">
    // <div class="inline-drawer">...</div></div>` (host is the direct
    // parent), but some wrap one more level (e.g.
    // `#translation_container > .translation_settings > .inline-drawer`,
    // `#regex_container > .regex_settings > .inline-drawer`). Look for
    // a direct child first; fall back to first descendant otherwise.
    let drawer = host.locator('> .inline-drawer').first();
    if ((await drawer.count()) === 0) {
        drawer = host.locator('.inline-drawer').first();
    }
    const content = drawer.locator('> .inline-drawer-content');
    const isHidden = await content.evaluate(el => {
        const style = el.style.display;
        if (style === 'none') return true;
        if (style === 'block' || style === '') {
            const computed = window.getComputedStyle(el);
            return computed.display === 'none';
        }
        return false;
    });
    if (!isHidden) return;
    const toggle = drawer.locator('> .inline-drawer-toggle').first();
    const icon = toggle.locator('.inline-drawer-icon').first();
    await ((await icon.count()) > 0 ? icon : toggle).click();
    await content.waitFor({ state: 'visible', timeout: 15_000 });
}

/**
 * Select a character by display name. Real path: open the right nav drawer
 * if closed, click the matching card, wait for chat panel to settle.
 *
 * The "programmatic" sibling is selectCharacterProgrammatic — use only when
 * the test explicitly needs to bypass card rendering (e.g. comparing UI
 * click vs API selection).
 */
export async function selectCharacterByName(page, name) {
    // Seed data roots that were not marked as onboarded show the welcome
    // popup on boot; a user dismisses it before reaching the list.
    const onboarding = page.locator('dialog.popup[open]', { hasText: /Welcome to Luker|歡迎使用|欢迎使用/ }).first();
    if (await onboarding.isVisible()) {
        await onboarding.locator('.popup-button-cancel, .popup-button-ok').first().click();
        await onboarding.waitFor({ state: 'detached', timeout: 5000 });
    }

    await setDrawerState(page.locator('#rightNavHolder'), true);

    // If a prior character was already selected, the right drawer is
    // showing the character-edit panel rather than the list. Click the
    // "Characters" sub-panel button so #rm_print_characters_block becomes
    // visible again.
    const listVisible = await page.locator('#rm_print_characters_block:visible').count().catch(() => 0);
    if (!listVisible) {
        await page.locator('#rm_button_characters').click();
        await page.locator('#rm_print_characters_block').waitFor({ state: 'visible', timeout: 10_000 });
    }

    const charBlock = page.locator('#rm_print_characters_block');
    if (!(await charBlock.isVisible())) {
        await page.locator('#rm_button_characters').click();
    }
    await charBlock.waitFor({ state: 'visible', timeout: 10_000 });

    const card = charBlock.locator('.character_select', { hasText: name }).first();
    await card.waitFor({ state: 'visible', timeout: 10_000 });
    await card.click();

    await expect(page.locator('#character_name_pole')).toHaveValue(name, { timeout: 10_000 });

    // Selecting a character opens the character editor panel inside the
    // right drawer, which then overlays the chat composer. Close the
    // drawer so subsequent send-area gestures aren't intercepted by the
    // character_name_pole / description_textarea inputs.
    await closeRightNavDrawer(page);
}

/** Open the top bar drawer whose `.drawer` wrapper has id `drawerId` if it's closed. */
export async function openTopDrawer(page, drawerId) {
    await setDrawerState(page.locator(`#${drawerId}`), true);
}

/** Close the top bar drawer whose `.drawer` wrapper has id `drawerId` if it's open. */
export async function closeTopDrawer(page, drawerId) {
    const content = page.locator(`#${drawerId} > .drawer-content`);
    if (!(await content.evaluate(el => el.classList.contains('closedDrawer')))) {
        await page.locator(`#${drawerId} > .drawer-toggle`).click();
    }
    await content.waitFor({ state: 'hidden', timeout: 5000 });
}

const USER_SETTINGS_CATEGORIES = new Set(['appearance', 'chat', 'notifications', 'characters', 'advanced']);

/** Open the User Settings drawer if it's closed. */
export async function openUserSettingsDrawer(page) {
    await openTopDrawer(page, 'user-settings-button');
    await expect(page.locator('#user-settings-block')).toHaveClass(/\bopenDrawer\b/, { timeout: 5000 });
}

/**
 * Switch the open User Settings drawer to a category tab via a real click.
 * @param {import('@playwright/test').Page} page
 * @param {'appearance' | 'chat' | 'notifications' | 'characters' | 'advanced'} category
 */
export async function selectUserSettingsCategory(page, category) {
    if (!USER_SETTINGS_CATEGORIES.has(category)) {
        throw new Error(`Unknown User Settings category: ${category}`);
    }
    const tab = page.locator(`#user-settings-block [role="tab"][data-us-category-tab="${category}"]`);
    await tab.waitFor({ state: 'visible', timeout: 5000 });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 5000 });
    await expect(page.locator(`#us_panel_${category}`)).toBeVisible({ timeout: 5000 });
}

/**
 * Expand a collapsible `<details>` disclosure inside User Settings via a real
 * click on its `<summary>` if it is not already open.
 * @param {import('@playwright/test').Page} page
 * @param {string} detailsId
 */
export async function openUserSettingsDisclosure(page, detailsId) {
    const details = page.locator(`#${detailsId}`);
    await expect(details).toBeVisible({ timeout: 5000 });
    const isOpen = await details.evaluate(el => el.hasAttribute('open'));
    if (!isOpen) {
        await details.locator('> summary').click();
    }
    await expect(details).toHaveAttribute('open', '', { timeout: 5000 });
}

/** Close the right nav (character management) drawer if it's open. */
export async function closeRightNavDrawer(page) {
    const isOpen = await page.evaluate(() => {
        const i = document.querySelector('#rightNavDrawerIcon');
        return i && i.classList.contains('openIcon');
    });
    if (isOpen) {
        // The character editor covers the drawer toggle while it opens; a
        // DOM click closes the drawer without depending on hit-testing.
        await page.evaluate(() => document.querySelector('#rightNavHolder > .drawer-toggle')?.click());
        await page.waitForFunction(() => {
            const i = document.querySelector('#rightNavDrawerIcon');
            return i && i.classList.contains('closedIcon');
        }, { timeout: 3000 }).catch(() => {});
    }
}

/**
 * Programmatic character selection — only when the test specifically needs
 * to bypass card click (e.g. focused isolation tests). Default to
 * selectCharacterByName.
 */
export async function selectCharacterProgrammatic(page, name) {
    return page.evaluate((wantName) => {
        const ctx = window.Luker.getContext();
        const idx = ctx.characters.findIndex(c => c?.name === wantName);
        if (idx < 0) throw new Error(`character "${wantName}" not present`);
        const sel = document.querySelector(`#rm_print_characters_block .character_select[chid="${idx}"]`);
        if (sel) { sel.click(); return idx; }
        if (typeof ctx.selectCharacterById === 'function') {
            ctx.selectCharacterById(idx);
            return idx;
        }
        throw new Error('no selection path available');
    }, name);
}

/**
 * Type into #send_textarea and click #send_but without waiting for the
 * reply. For specs that act while the generation is in flight; use
 * sendMessageAndAwaitReply otherwise.
 */
export async function sendMessageViaUI(page, text) {
    await page.locator('#send_textarea').fill(text);
    await waitForConnected(page);
    // Any drawer-content under #top-settings-holder that's currently in
    // the .openDrawer state sits on top of #send_but and intercepts the
    // click. Close them all (the standard .drawer-toggle handler) so the
    // click lands on the composer. This is idempotent / no-op when no
    // drawer is open.
    await closeAnyOpenTopSettingsDrawer(page);
    await page.locator('#send_but').click();
}

/**
 * Send a user message by typing into #send_textarea and clicking #send_but.
 *
 * This is the DEFAULT send path. Waits for GENERATION_ENDED (the post-
 * streaming-flush event) so the reply text in ctx.chat and DOM are stable
 * before returning. Returns the rendered reply text from the .mes_text
 * element (not from ctx.chat).
 */
export async function sendMessageAndAwaitReply(page, text, { timeoutMs = 120_000 } = {}) {
    // GENERATION_ENDED fires after streaming flushes ctx.chat[id].mes —
    // safer than MESSAGE_RECEIVED, which fires before the streamed reply
    // content has fully replaced the "..." placeholder.
    const generationPromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('reply timeout')), to);
        // GENERATION_ENDED's payload is chat.length (i.e. id+1) so we
        // return chat.length-1 as the new assistant message id.
        const off = ctx.eventSource.on(ctx.eventTypes.GENERATION_ENDED, (chatLength) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.GENERATION_ENDED, off); } catch { /* ignore */ }
            resolve(Math.max(0, Number(chatLength) - 1));
        });
    }), timeoutMs);

    await sendMessageViaUI(page, text);

    const replyId = await generationPromise;
    // Read the rendered DOM, not ctx.chat — that's the whole point.
    const replyText = await page.locator(`.mes[mesid="${replyId}"] .mes_text`).first().innerText({ timeout: 30_000 });
    return { replyId, text: replyText };
}

/**
 * Hover the last message so its swipe chevrons fade in, then click one.
 * The chevrons carry visibility:hidden while the fade runs, so the
 * actionability wait in click() covers the transition.
 */
async function clickLastMessageSwipe(page, chevronClass) {
    const lastMes = page.locator('#chat .last_mes');
    await lastMes.hover();
    await lastMes.locator(`.${chevronClass}`).click();
}

/**
 * Trigger a swipe (regen variant) on the latest assistant message via the
 * real .swipe_right button. Returns the new variant text from DOM.
 */
export async function swipeRightOnLatest(page, { timeoutMs = 120_000 } = {}) {
    const swipePromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('swipe timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_SWIPED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await waitForConnected(page);
    await clickLastMessageSwipe(page, 'swipe_right');
    const swipeId = await swipePromise;
    const text = await page.locator(`.mes[mesid="${swipeId}"] .mes_text`).first().innerText({ timeout: 30_000 });
    return { swipeId, text };
}

export async function swipeLeftOnLatest(page, { timeoutMs = 120_000 } = {}) {
    const swipePromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('swipe timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_SWIPED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_SWIPED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await clickLastMessageSwipe(page, 'swipe_left');
    const swipeId = await swipePromise;
    const text = await page.locator(`.mes[mesid="${swipeId}"] .mes_text`).first().innerText({ timeout: 30_000 });
    return { swipeId, text };
}

/**
 * Edit a message via the real UI: click the .mes_edit pencil, replace the
 * editable .mes_text contents, click .mes_edit_done.
 *
 * The contenteditable lives on .mes_text once edit mode is active; we
 * select-all and type the new value so the saved text includes any input
 * event handlers (e.g. auto-resize, markdown preview).
 */
export async function editMessageViaUI(page, mesid, newText) {
    const mes = page.locator(`.mes[mesid="${mesid}"]`);
    await mes.waitFor({ state: 'visible', timeout: 10_000 });
    // The .mes_edit pencil is revealed by hovering the message.
    await mes.hover();
    await mes.locator('.mes_edit').first().click();
    const editArea = mes.locator('.edit_textarea, .mes_text').first();
    await editArea.waitFor({ state: 'visible', timeout: 5000 });
    // .mes_text becomes contenteditable; .fill works on textarea elements
    // only, so for the contenteditable path we select-all + type.
    const isTextarea = await editArea.evaluate(el => el.tagName.toLowerCase() === 'textarea');
    if (isTextarea) {
        await editArea.fill(newText);
    } else {
        await editArea.click();
        await editArea.press('ControlOrMeta+a');
        await editArea.press('Delete');
        await editArea.type(newText);
    }
    const saved = page.waitForResponse(response => response.request().method() === 'POST' && /\/api\/(chats\/(save|patch)|chats\/group\/(save|patch))$/.test(new URL(response.url()).pathname));
    await mes.locator('.mes_edit_done').first().click();
    if (!(await saved).ok()) throw new Error('Edited chat was not saved');
    await mes.locator('.edit_textarea').waitFor({ state: 'detached' });
}

/**
 * Delete a message via the real UI: click .mes_edit, then .mes_edit_delete,
 * then accept the confirm popup when `power_user.confirm_message_delete`
 * is on (the default), exactly as a user answers it.
 *
 * Returns after `MESSAGE_DELETED` has fired. The signal is parked on
 * `window.__deleteSignal` and polled with waitForFunction rather than
 * returned through a long-lived page-side Promise.
 */
export async function deleteMessageViaUI(page, mesid) {
    const mes = page.locator(`.mes[mesid="${mesid}"]`);
    await mes.waitFor({ state: 'visible', timeout: 10_000 });
    await mes.hover();
    await mes.locator('.mes_edit').first().click();
    const deleteButton = mes.locator('.mes_edit_delete').first();
    await deleteButton.waitFor({ state: 'visible', timeout: 5000 });

    // Register the MESSAGE_DELETED listener BEFORE the click so it is in
    // place by the time deleteMessage emits. The confirm flag is read, not
    // written: it decides whether the user sees a dialog to answer.
    const confirmDelete = await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        window.__deleteSignal = { resolved: false, id: null };
        const off = (id) => {
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_DELETED, off); } catch { /* ignore */ }
            window.__deleteSignal.resolved = true;
            window.__deleteSignal.id = id;
        };
        ctx.eventSource.on(ctx.eventTypes.MESSAGE_DELETED, off);
        return ctx.powerUserSettings?.confirm_message_delete !== false;
    });

    await deleteButton.click();

    if (confirmDelete) {
        const popup = page.locator('dialog.popup[open]').last();
        await popup.waitFor({ state: 'visible', timeout: 5000 });
        await popup.locator('.popup-button-ok').click();
    }

    await page.waitForFunction(() => window.__deleteSignal?.resolved === true, null, { timeout: 20_000 });
}

/**
 * Open the options dropdown ($('#options')) and click an item by id.
 * Used for continue, regenerate, impersonate, new chat, etc.
 */
export async function openOptionsAndClick(page, optionId) {
    await page.locator('#options_button').click();
    // Some upstream option ids exist twice in index.html (e.g.
    // option_close_chat has a permanently displayNone twin); pick the
    // visible one so strict mode doesn't reject the locator.
    const item = page.locator(`#${optionId}:visible`).first();
    await item.waitFor({ state: 'visible', timeout: 5000 });
    // The item handler hides the menu itself once its action has run.
    await item.click();
}

/**
 * Continue the last assistant message via the real options dropdown.
 * Returns the new full text from DOM.
 */
export async function continueViaUI(page, { timeoutMs = 120_000 } = {}) {
    const continuePromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('continue timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_RECEIVED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await waitForConnected(page);
    await openOptionsAndClick(page, 'option_continue');
    const id = await continuePromise;
    const text = await page.locator(`.mes[mesid="${id}"] .mes_text`).first().innerText({ timeout: 30_000 });
    return { id, text };
}

/**
 * Regenerate the last assistant message via the real options dropdown.
 * Returns the new reply from DOM.
 */
export async function regenerateViaUI(page, { timeoutMs = 120_000 } = {}) {
    const regenPromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('regenerate timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.MESSAGE_RECEIVED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.MESSAGE_RECEIVED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await waitForConnected(page);
    await openOptionsAndClick(page, 'option_regenerate');
    const id = await regenPromise;
    const text = await page.locator(`.mes[mesid="${id}"] .mes_text`).first().innerText({ timeout: 30_000 });
    return { id, text };
}

/**
 * Impersonate via the real options dropdown. Waits for the impersonate
 * text to land in #send_textarea (the UX contract: impersonate writes the
 * proposed user line into the input bar, not into chat).
 */
export async function impersonateViaUI(page, { timeoutMs = 60_000 } = {}) {
    await waitForConnected(page);
    await openOptionsAndClick(page, 'option_impersonate');
    // Wait until #send_textarea contains non-empty text (the impersonate
    // payload). We bound by mock latency.
    await page.waitForFunction(() => {
        const ta = document.querySelector('#send_textarea');
        return ta && ta.value && ta.value.length > 0;
    }, { timeout: timeoutMs });
    return page.locator('#send_textarea').inputValue();
}

/**
 * Branch from a message via the message-action button .mes_create_branch.
 * The default behavior creates a new chat with the prefix copied; ST emits
 * CHAT_CHANGED on the switch.
 */
export async function branchFromMessageViaUI(page, mesid, { timeoutMs = 30_000 } = {}) {
    const mes = page.locator(`.mes[mesid="${mesid}"]`);
    await mes.waitFor({ state: 'visible', timeout: 10_000 });
    // Reveal the extra mes buttons (ellipsis hint) so .mes_create_branch
    // is clickable, then click.
    await mes.hover();
    await mes.locator('.extraMesButtonsHint').first().click();
    const branchBtn = mes.locator('.mes_create_branch').first();
    await branchBtn.waitFor({ state: 'visible', timeout: 5000 });
    const chatPromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('branch timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await branchBtn.click();
    return chatPromise;
}

/**
 * Start a fresh empty chat for the active character via the real options
 * dropdown. Real path: click #options_button → click #option_start_new_chat
 * → accept the "Start new chat?" confirm popup. ST emits CHAT_CHANGED on
 * the switch. Returns the new chat id (the value emitted by CHAT_CHANGED).
 *
 * Used by merge/split e2e tests that need to set up multiple sibling chats
 * under the same character.
 */
export async function createNewChatViaUI(page, { timeoutMs = 30_000 } = {}) {
    const chatPromise = page.evaluate((to) => new Promise((resolve, reject) => {
        const ctx = window.Luker.getContext();
        const t = setTimeout(() => reject(new Error('new-chat timeout')), to);
        const off = ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, (id) => {
            clearTimeout(t);
            try { ctx.eventSource.removeListener(ctx.eventTypes.CHAT_CHANGED, off); } catch { /* ignore */ }
            resolve(id);
        });
    }), timeoutMs);
    await openOptionsAndClick(page, 'option_start_new_chat');
    // ST always shows a "Start new chat?" confirm popup (see script.js
    // around line 20036). Accept the topmost popup OK.
    const popup = page.locator('dialog.popup[open]').last();
    await popup.waitFor({ state: 'visible', timeout: 5000 });
    await popup.locator('.popup-button-ok').click();
    return chatPromise;
}

/**
 * Rename the currently-open chat via the Manage Chat Files UI. Mirrors the
 * gesture sequence used by tests/e2e/chat/13-rename-chat.e2e.js:
 *   1. Open options → Manage chat files (option_select_chat).
 *   2. Find the row whose .select_chat_block_filename matches the current
 *      chat id, click its .renameChatButton pencil.
 *   3. Fill the popup input with the new name, click OK.
 *   4. Wait until ctx.getCurrentChatId() flips to the new name.
 *
 * Side effect: ST's rename handler re-opens #shadow_select_chat_popup on
 * a 250ms delay AFTER the rename completes. We deliberately do NOT try
 * to close that popup here — the close-and-reopen race is hard to win
 * reliably. Downstream helpers that need the options dropdown should be
 * popup-aware (e.g. openMergeDialogViaUI detects the popup and skips the
 * options click), and callers that need a clean state should explicitly
 * close it themselves.
 */
export async function renameCurrentChatViaUI(page, newName) {
    const originalChatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
    await openOptionsAndClick(page, 'option_select_chat');
    const row = page.locator('.select_chat_block_wrapper', { has: page.locator('.select_chat_block_filename', { hasText: originalChatId }) }).first();
    await row.waitFor({ state: 'visible', timeout: 10_000 });
    await row.locator('.renameChatButton').click();
    const popup = page.locator('dialog.popup[open]').last();
    const popupInput = popup.locator('.popup-input').last();
    await popupInput.waitFor({ state: 'visible', timeout: 5000 });
    await popupInput.fill(newName);
    await popup.locator('.popup-button-ok').click();
    await page.waitForFunction((expected) => {
        return window.Luker.getContext().getCurrentChatId() === expected;
    }, newName, { timeout: 15_000 });
}

/**
 * Abort an in-flight generation by clicking the stop button. Real DOM —
 * no underlying-API fallback. If the stop button is hidden because no
 * generation is in flight, this throws.
 */
export async function abortGenerationViaUI(page, { timeoutMs = 10_000 } = {}) {
    const stop = page.locator('#mes_stop');
    await stop.waitFor({ state: 'visible', timeout: timeoutMs });
    await stop.click();
}

/**
 * @deprecated Use deleteMessageViaUI. Delete the LAST message; tests
 * that need a specific id should call deleteMessageViaUI directly.
 */
export async function deleteLastMessage(page) {
    const lastMesId = await page.evaluate(() => {
        const ctx = window.Luker.getContext();
        return ctx.chat.length - 1;
    });
    return deleteMessageViaUI(page, lastMesId);
}

/**
 * Capture the chat state. Reads ctx.chat for the structural snapshot
 * (used for cross-restart equality), but tests should ALSO read DOM
 * (.mes_text) for the live assertion — both checks together prove the
 * server-side state matches what the user sees.
 */
export async function getChatSnapshot(page) {
    return page.evaluate(() => {
        const ctx = window.Luker.getContext();
        return {
            chatId: ctx.getCurrentChatId?.(),
            length: ctx.chat?.length,
            messages: ctx.chat?.map(m => ({
                name: m.name,
                is_user: !!m.is_user,
                mes: m.mes,
                swipes: Array.isArray(m.swipes) ? m.swipes.slice() : undefined,
                swipe_id: m.swipe_id,
            })),
            metadata: ctx.chatMetadata,
        };
    });
}

/**
 * Read the rendered text of every message in the chat — the load-bearing
 * DOM-side complement to getChatSnapshot. Use this when asserting that
 * the user sees what we expect; assert both this AND the ctx snapshot
 * for full coverage.
 */
export async function getRenderedChatTexts(page) {
    return page.locator('#chat .mes .mes_text').allInnerTexts();
}

/**
 * Accept the topmost popup (ST's in-DOM popup, not window.confirm). Used
 * for delete-character, delete-world-info, etc.
 */
async function dismissTopmostPopupButton(page, buttonSelector, { timeoutMs = 5000 } = {}) {
    const popup = page.locator('dialog.popup[open], .popup:visible').last();
    const button = popup.locator(buttonSelector);
    await button.waitFor({ state: 'visible', timeout: timeoutMs });
    const popupId = await popup.getAttribute('data-id');
    await button.click();
    if (popupId) {
        await page.locator(`.popup[data-id="${popupId}"]`).waitFor({ state: 'detached', timeout: timeoutMs });
    } else {
        await button.waitFor({ state: 'hidden', timeout: timeoutMs });
    }
}

export async function acceptTopmostPopup(page, { timeoutMs = 5000 } = {}) {
    await dismissTopmostPopupButton(page, '.popup-button-ok', { timeoutMs });
}

export async function cancelTopmostPopup(page, { timeoutMs = 5000 } = {}) {
    await dismissTopmostPopupButton(page, '.popup-button-cancel', { timeoutMs });
}

/**
 * If a popup with a text input is on top, type the value and accept.
 * Used for "Save preset as…" / "Rename chat" / similar.
 */
export async function fillTopmostPopupAndAccept(page, text, { timeoutMs = 5000 } = {}) {
    const popup = page.locator('.popup:visible').last();
    await popup.waitFor({ state: 'visible', timeout: timeoutMs });
    const input = popup.locator('input[type="text"], textarea').first();
    await input.waitFor({ state: 'visible', timeout: timeoutMs });
    await input.fill(text);
    await popup.locator('.popup-button-ok').first().click();
}

/**
 * Install a minimal director-mode orchestrator profile through the visible
 * Orchestra Lens UI (enable director mode, set tool-call retries, and import
 * the portable preset file).
 */
export async function installMinimalDirectorProfile(page, options = {}) {
    const { installMinimalDirectorProfile: installViaUI } = await import('./ui-orchestrator.js');
    return installViaUI(page, options);
}

/**
 * Create a new user via the real New User page of user management.
 * Follows the exact click path a real admin would take:
 *
 *   1. Open user management (drawer → #admin_button).
 *   2. Click "New User".
 *   3. Fill display name → the page suggests a handle; overwrite it with
 *      the desired handle explicitly (typing a handle stops the
 *      suggestion).
 *   4. Fill password + confirm password.
 *   5. Click Create.
 *   6. Wait until the user appears in the user list (proves the create
 *      round-tripped through /api/users/create and the list re-rendered
 *      from /api/users/get).
 *
 * Requires `enableUserAccounts:true` at server boot; on single-user mode
 * the page still opens but the created user can never actually log in.
 *
 * @param {import('@playwright/test').Page} page
 * @param {{ handle: string, name: string, password?: string }} spec
 */
export async function createUserViaAdminUI(page, { handle, name, password = '' }) {
    await openUserManagement(page);
    const win = accountWindow(page);
    await win.locator('[data-act="adm-push"][data-view="adminNew"]').click();
    await expect(pageHead(page)).toHaveAttribute('data-view', 'adminNew');
    await win.locator('[data-model="top.form.name"]').fill(name);
    await win.locator('[data-model="top.form.handle"]').fill(handle);
    if (password) {
        await win.locator('[data-model="top.form.password"]').fill(password);
        await win.locator('[data-model="top.form.confirm"]').fill(password);
    }
    await win.locator('[data-act="adm-create"]').click();
    // Success returns to the user list.
    await expect(pageHead(page)).toHaveAttribute('data-view', 'users', { timeout: 30_000 });
    await expect(win.locator(`[data-act="adm-user"][data-handle="${handle}"]`).first()).toBeVisible({ timeout: 30_000 });
}

/**
 * Resolve the `.luker-select` wrapper element from either the backing `<select>`
 * or the wrapper itself.
 */
export function lukerSelectWrapper(selectOrWrapperLocator) {
    return selectOrWrapperLocator.locator(
        'xpath=ancestor-or-self::div[contains(concat(" ", normalize-space(@class), " "), " luker-select ")][1]',
    );
}

/**
 * Resolve the visible `.luker-select-trigger` control from either the backing
 * `<select>` or its `.luker-select` wrapper.
 */
export function lukerSelectTrigger(selectOrWrapperLocator) {
    return lukerSelectWrapper(selectOrWrapperLocator).locator(':scope > .luker-select-trigger');
}

/**
 * Open a `luker-select` dropdown through its visible trigger and return the
 * exact floating panel referenced by `aria-controls`.
 */
export async function openLukerSelect(page, selectOrWrapperLocator, { timeoutMs = 10_000 } = {}) {
    const trigger = lukerSelectTrigger(selectOrWrapperLocator);
    await expect(trigger).toBeVisible({ timeout: timeoutMs });
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.click();
    }
    const panelId = await trigger.getAttribute('aria-controls');
    if (!panelId) {
        throw new Error('luker-select trigger is missing aria-controls');
    }
    const panel = page.locator(`#${panelId}`);
    await expect(panel).toBeVisible({ timeout: timeoutMs });
    return panel;
}

/**
 * Select an option in a `luker-select` dropdown through real visible UI clicks.
 * Accepts a string value, `{ value }`, or `{ label }`.
 */
export async function selectLukerOption(page, selectOrWrapperLocator, target, { timeoutMs = 10_000 } = {}) {
    const panel = await openLukerSelect(page, selectOrWrapperLocator, { timeoutMs });
    const byLabel = Boolean(target && typeof target === 'object' && target.label !== undefined);
    const wantedLabel = byLabel ? String(target.label) : '';
    const wantedValue = byLabel ? '' : String((target && typeof target === 'object') ? (target.value ?? '') : (target ?? ''));
    const escapedLabel = wantedLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedValue = wantedValue.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

    const findOption = () => (byLabel
        ? panel.locator('.luker-select-option').filter({
            has: page.locator('.luker-select-option__label', { hasText: new RegExp(`^${escapedLabel}$`) }),
        }).first()
        : panel.locator(`.luker-select-option[data-value="${escapedValue}"]`).first());

    let opt = findOption();
    if ((await opt.count()) === 0) {
        // Expand any collapsed group headers (e.g. card-bound optgroups when total options < search threshold).
        const collapsedGroups = panel.locator('.luker-select-group:not(.is-expanded)');
        let guard = 0;
        while ((await opt.count()) === 0 && (await collapsedGroups.count()) > 0 && guard < 32) {
            guard += 1;
            await collapsedGroups.first().click();
            opt = findOption();
        }
    }
    if ((await opt.count()) === 0) {
        const searchTerm = byLabel ? wantedLabel : wantedValue;
        const search = panel.locator('.luker-select-search__input');
        if (searchTerm && await search.isVisible().catch(() => false)) {
            await search.fill(searchTerm);
            opt = findOption();
        }
    }

    await expect(opt).toBeVisible({ timeout: timeoutMs });
    await opt.click();
    await expect(panel).toBeHidden({ timeout: timeoutMs });
}

/**
 * Select an option on a `<select>` via real UI interaction:
 * - When enhanced as `.luker-select`, clicks `.luker-select-trigger` and the
 *   matching `.luker-select-option` row.
 * - When rendered as a native `<select>`, uses Playwright's `selectOption`.
 *
 * Accepts a string value, `{ value }`, `{ label }`, or `{ optionId }`.
 */
export async function selectDropdownOption(page, selectLocator, target, { timeoutMs = 10_000 } = {}) {
    await selectLocator.waitFor({ state: 'attached', timeout: timeoutMs });
    const spec = (target && typeof target === 'object') ? target : { value: String(target ?? '') };
    const resolved = await selectLocator.evaluate((sel, q) => {
        if (!(sel instanceof HTMLSelectElement)) {
            throw new Error('selectDropdownOption requires a <select> element');
        }
        const options = Array.from(sel.options);
        const index = options.findIndex((opt) => {
            if (q.optionId !== undefined) return opt.id === String(q.optionId);
            if (q.label !== undefined) return String(opt.textContent ?? '').trim() === String(q.label).trim();
            return String(opt.value ?? '') === String(q.value ?? '');
        });
        if (index < 0) return null;
        const opt = options[index];
        return {
            isLukerSelect: Boolean(sel.closest('.luker-select')),
            index,
            value: String(opt.value ?? ''),
            label: String(opt.textContent ?? '').trim(),
            hasValueAttr: opt.hasAttribute('value'),
        };
    }, spec);

    if (!resolved) {
        throw new Error(`selectDropdownOption: option not found for ${JSON.stringify(spec)}`);
    }

    if (resolved.isLukerSelect) {
        const lukerTarget = resolved.hasValueAttr || spec.value !== undefined
            ? { value: resolved.value }
            : { label: resolved.label };
        await selectLukerOption(page, selectLocator, lukerTarget, { timeoutMs });
        return;
    }

    await expect(selectLocator).toBeVisible({ timeout: timeoutMs });
    await selectLocator.selectOption({ index: resolved.index });
}

/**
 * Selects a theme through the rendered `luker-select` dropdown attached to
 * `#themes` (the real visible widget, not the hidden `<select>`).
 *
 * @param {import('@playwright/test').Page} page
 * @param {string} themeLabel Exact option text or theme name to select.
 */
export async function selectThemeOption(page, themeLabel) {
    await selectLukerOption(page, page.locator('#themes'), { label: themeLabel });
}
