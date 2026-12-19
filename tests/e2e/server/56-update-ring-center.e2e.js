// End-to-end verification of the unified Update Center and three-ring system
// (`release`, `prerelease`, `dev`) over a real Luker server and real HTTP GitHub
// API stub. Every step drives the actual DOM controls (onboarding radio cards,
// Update Center dialog, User Settings ring dropdown, and manual Check button).

import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getVersion } from '../../../src/util.js';
import { startServer } from '../../harness/server.js';
import { startReleaseStub } from '../_lib/releaseStub.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, openUserSettingsDrawer, reloadAndAwait } from '../_lib/page.js';

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../package.json'), 'utf8'));
const [major, minor] = pkg.version.match(/^(\d+)\.(\d+)/).slice(1).map(Number);
const STABLE_TAG = 'v0.0.1';
const RC_TAG = `v${major}.${minor + 1}.0-rc.1`;
const RC_NOTES_HEADING = 'Release Candidate Highlights';
const RC_NOTES_ITEM = 'Unified Update Center across server and desktop';
const DEV_COMMITS = [
    {
        sha: '1234567890abcdef1234567890abcdef12345678',
        message: 'feat: stream unified update progress',
        date: '2026-11-29T12:00:00Z',
    },
    {
        sha: 'abcdef1234567890abcdef1234567890abcdef12',
        message: 'fix: align ring selector focus behavior',
        date: '2026-11-28T10:00:00Z',
    },
];

let server;
let stub;
let versionInfo;
let releaseRingOutcome;

function onboardingDialog(page) {
    return page.locator('dialog.popup.uc-dialog.uc-onboarding-dialog');
}

function updateCenterDialog(page) {
    return page.locator('dialog.popup.uc-dialog:not(.uc-onboarding-dialog)');
}

function anyUpdateDialog(page) {
    return page.locator('dialog.popup.uc-dialog');
}

function listRequests() {
    return stub.requests.filter(request => request.path.endsWith('/releases'));
}

function latestRequests() {
    return stub.requests.filter(request => request.path.endsWith('/releases/latest'));
}

function compareRequests() {
    return stub.requests.filter(request => /\/compare\/.+/.test(request.path));
}

function commitRequests() {
    return stub.requests.filter(request => request.path.endsWith('/commits'));
}

async function closeUpdateCenter(page) {
    const dialog = updateCenterDialog(page);
    await dialog.locator('.uc-head button[aria-label="Close"]').click();
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
}

async function closeModalIfOpenedOnSwitch(page) {
    if (releaseRingOutcome.opensModalOnSwitch) {
        await closeUpdateCenter(page);
    }
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    versionInfo = await getVersion();
    const canSelfSwitch = Boolean(versionInfo.gitManageable && versionInfo.gitTag !== STABLE_TAG);
    releaseRingOutcome = canSelfSwitch
        ? {
            opensModalOnSwitch: true,
            title: 'Switch Version',
            bodyText: 'The installed version is newer than the latest release on this channel.',
        }
        : {
            opensModalOnSwitch: false,
            title: 'Up to Date',
            bodyText: 'Current channel: Release',
        };
    stub = await startReleaseStub({
        tag: STABLE_TAG,
        releases: [
            { tag: STABLE_TAG, body: 'Stable baseline release' },
            { tag: RC_TAG, body: `## ${RC_NOTES_HEADING}\n- ${RC_NOTES_ITEM}` },
        ],
        commits: DEV_COMMITS,
        compareAheadBy: DEV_COMMITS.length,
    });
    server = await startServer({
        scope,
        batchKey: 'server',
        scenarioId: 'update-ring-center',
        extraEnv: { LUKER_GITHUB_API_BASE: stub.baseURL },
    });
    markOnboarded({ dataRoot: server.dataRoot });
});

test.afterAll(async () => {
    await stub?.stop();
});

test('ring onboarding, settings persistence, and three-ring Update Center flows work end to end', async ({ page }) => {
    await page.addInitScript(() => { localStorage.setItem('language', 'en'); });
    // Clear any non-blocking CLI startup check made by the server process before the browser connects.
    stub.clearRequests();
    await awaitMainUI(page, server.baseURL);

    // 1. First visit with updateRing === null opens Ring Onboarding with prerelease checked by default.
    const onboarding = onboardingDialog(page);
    await expect(onboarding).toBeVisible({ timeout: 30_000 });
    await expect(onboarding.locator('.uc-title')).toHaveText('Choose Update Channel');
    await expect(onboarding.locator('[data-ring="prerelease"]')).toHaveAttribute('aria-checked', 'true');
    await expect(onboarding.locator('[data-ring="release"]')).toHaveAttribute('aria-checked', 'false');
    await expect(onboarding.locator('[data-ring="dev"]')).toHaveAttribute('aria-checked', 'false');
    expect(stub.requests).toHaveLength(0);

    // 2. Confirming prerelease persists the ring, queries /releases, and opens Update Center with RC notes.
    const confirmRingSave = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/users/update/ring'
        && response.request().method() === 'POST');
    const confirmCheck = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/system/update-check'
        && response.request().method() === 'POST');
    await onboarding.locator('button.popup-btn.is-primary').click();
    expect((await confirmRingSave).ok()).toBe(true);
    expect((await confirmCheck).ok()).toBe(true);

    await expect(onboarding).toHaveCount(0, { timeout: 10_000 });
    const dialog = updateCenterDialog(page);
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    expect(listRequests().length).toBeGreaterThan(0);
    expect(latestRequests()).toHaveLength(0);
    await expect(dialog.locator('.uc-title')).toHaveText('Update Available');
    await expect(dialog.locator('.uc-range-pill')).toContainText(`v${pkg.version} → ${RC_TAG}`);
    await expect(dialog.locator('.uc-release-card')).toContainText(RC_NOTES_HEADING);
    await expect(dialog.locator('.uc-release-card')).toContainText(RC_NOTES_ITEM);
    await expect(dialog.locator('select.uc-ring-select')).toHaveValue('prerelease');

    // 3. Closing modal and opening User Settings shows prerelease; switching to release saves and persists.
    await closeUpdateCenter(page);
    await openUserSettingsDrawer(page);
    const settingsRingSelect = page.locator('#luker_update_ring');
    await expect(settingsRingSelect).toBeVisible();
    await expect(settingsRingSelect).toHaveValue('prerelease');

    stub.clearRequests();
    const switchToReleaseSave = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/users/update/ring'
        && response.request().method() === 'POST');
    const switchToReleaseCheck = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/system/update-check'
        && response.request().method() === 'POST');
    await settingsRingSelect.selectOption('release');
    expect((await switchToReleaseSave).ok()).toBe(true);
    expect((await switchToReleaseCheck).ok()).toBe(true);
    expect(latestRequests().length).toBeGreaterThan(0);
    expect(listRequests()).toHaveLength(0);

    await closeModalIfOpenedOnSwitch(page);

    // Reloading with persisted release ring queries /releases/latest and shows neither onboarding nor RC prompt.
    stub.clearRequests();
    const reloadCheck = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/system/update-check'
        && response.request().method() === 'POST');
    await reloadAndAwait(page, server.baseURL);
    expect((await reloadCheck).ok()).toBe(true);

    await expect(anyUpdateDialog(page)).toHaveCount(0);
    expect(latestRequests().length).toBeGreaterThan(0);
    expect(listRequests()).toHaveLength(0);

    await openUserSettingsDrawer(page);
    await expect(settingsRingSelect).toHaveValue('release');

    // 4. Clicking Check for Updates opens Update Center showing up-to-date status on release.
    await page.locator('#luker_check_update_button').click();
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.locator('select.uc-ring-select')).toHaveValue('release');
    await expect(dialog.locator('.uc-title')).toHaveText(releaseRingOutcome.title);
    await expect(dialog).toContainText(releaseRingOutcome.bodyText);

    // 5. Switching to dev inside Update Center queries /compare/... and renders recent dev commits.
    stub.clearRequests();
    const switchToDevSave = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/users/update/ring'
        && response.request().method() === 'POST');
    const switchToDevCheck = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/system/update-check'
        && response.request().method() === 'POST');
    await dialog.locator('select.uc-ring-select').selectOption('dev');
    expect((await switchToDevSave).ok()).toBe(true);
    expect((await switchToDevCheck).ok()).toBe(true);

    await expect(dialog.locator('.uc-commits-card')).toBeVisible({ timeout: 30_000 });
    expect(compareRequests().length).toBeGreaterThan(0);
    await expect(dialog.locator('.uc-commits-card')).toContainText('Recent Commits');
    await expect(dialog.locator('.uc-commits-card')).toContainText('2 commits behind');
    await expect(dialog.locator('.uc-commits-card')).toContainText('123456789');
    await expect(dialog.locator('.uc-commits-card')).toContainText('feat: stream unified update progress');
    await expect(dialog.locator('.uc-commits-card')).toContainText('abcdef123');
    await expect(dialog.locator('.uc-commits-card')).toContainText('fix: align ring selector focus behavior');

    // Re-open User Settings drawer (which auto-closed while interacting with the modal) and verify ring sync + /commits fallback.
    await closeUpdateCenter(page);
    await openUserSettingsDrawer(page);
    await expect(settingsRingSelect).toHaveValue('dev');

    stub.setCompareStatus(404);
    stub.clearRequests();
    await page.locator('#luker_check_update_button').click();
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.locator('.uc-commits-card')).toBeVisible({ timeout: 30_000 });
    expect(commitRequests().length).toBeGreaterThan(0);
    await expect(dialog.locator('.uc-commits-card')).toContainText('feat: stream unified update progress');
});

async function dismissStartupUpdateModals(page) {
    const onboarding = onboardingDialog(page);
    const dialog = updateCenterDialog(page);
    const firstShown = await Promise.race([
        onboarding.waitFor({ state: 'visible', timeout: 10_000 }).then(() => 'onboarding', () => null),
        dialog.waitFor({ state: 'visible', timeout: 10_000 }).then(() => 'update', () => null),
    ]);
    if (!firstShown) return;
    if (firstShown === 'onboarding') {
        await onboarding.locator('button.popup-btn.is-primary').click();
        await onboarding.waitFor({ state: 'detached', timeout: 10_000 });
        const dialogShown = await dialog.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
        if (!dialogShown) return;
    }
    await dialog.locator('.uc-head-controls button').click();
    await dialog.waitFor({ state: 'detached', timeout: 10_000 });
}

function findOverlappingSiblings(children) {
    const overlaps = [];
    for (let i = 0; i < children.length; i++) {
        for (let j = i + 1; j < children.length; j++) {
            const a = children[i].rect;
            const b = children[j].rect;
            if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) {
                overlaps.push(`${children[i].id} overlaps ${children[j].id}`);
            }
        }
    }
    return overlaps;
}

test('mobile User Settings header keeps version and update controls within drawer bounds', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => { localStorage.setItem('language', 'zh-cn'); });
    await awaitMainUI(page, server.baseURL);

    // If running standalone before a ring is persisted, finish onboarding via the real modal.
    await dismissStartupUpdateModals(page);

    await openUserSettingsDrawer(page);
    await expect(page.locator('#luker_update_controls')).toBeVisible();
    await expect(page.locator('#luker_update_ring')).toBeVisible();
    await expect(page.locator('#luker_check_update_button')).toBeVisible();

    const layout = await page.evaluate(() => {
        const drawer = document.getElementById('user-settings-block');
        const row = drawer?.querySelector('[name="userSettingsRowOne"]');
        const titleSpan = row?.querySelector('h3 > span[data-i18n="User Settings"]');
        const versionEl = document.getElementById('version_display');
        const langBlock = document.getElementById('UI-language-block');
        const langLabel = langBlock?.querySelector('span[data-i18n="UI Language"]');
        const langSelect = document.getElementById('ui_language_select');
        const controls = document.getElementById('luker_update_controls');
        const label = controls?.querySelector('label[for="luker_update_ring"]');
        const select = document.getElementById('luker_update_ring');
        const button = document.getElementById('luker_check_update_button');

        const rectOf = (el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };

        const textLineCount = (el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length;
        };

        const drawerRect = rectOf(drawer);
        const rowRect = rectOf(row);
        const children = Array.from(row.children)
            .filter(el => getComputedStyle(el).display !== 'none')
            .map(el => ({ id: el.id || el.tagName, rect: rectOf(el) }));

        return {
            drawerOverflowX: drawer.scrollWidth - drawer.clientWidth,
            rowOverflowX: row.scrollWidth - row.clientWidth,
            drawerRect,
            rowRect,
            children,
            titleLineCount: textLineCount(titleSpan),
            langBlock: rectOf(langBlock),
            langLabel: rectOf(langLabel),
            langSelect: rectOf(langSelect),
            version: rectOf(versionEl),
            controls: rectOf(controls),
            label: rectOf(label),
            labelLineCount: textLineCount(label),
            select: rectOf(select),
            button: rectOf(button),
            buttonLineCount: textLineCount(button.querySelector('span')),
        };
    });

    expect(layout.drawerOverflowX).toBeLessThanOrEqual(1);
    expect(layout.rowOverflowX).toBeLessThanOrEqual(1);

    for (const box of [layout.langBlock, layout.version, layout.controls, layout.label, layout.select, layout.button]) {
        expect(box.left).toBeGreaterThanOrEqual(layout.drawerRect.left - 1);
        expect(box.right).toBeLessThanOrEqual(layout.drawerRect.right + 1);
    }

    // Header title and language label stay single-line alongside their controls.
    expect(layout.titleLineCount).toBe(1);
    expect(layout.langLabel.right).toBeLessThanOrEqual(layout.langSelect.left + 1);

    // Version display must wrap onto its own usable width instead of collapsing into a narrow vertical column.
    expect(layout.version.width).toBeGreaterThanOrEqual(layout.rowRect.width * 0.5);

    // Update channel label and check button text stay on single lines without vertical wrapping.
    expect(layout.labelLineCount).toBe(1);
    expect(layout.buttonLineCount).toBe(1);

    // Sibling blocks in userSettingsRowOne must not overlap each other.
    expect(findOverlappingSiblings(layout.children)).toEqual([]);
});
