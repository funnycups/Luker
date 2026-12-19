// The desktop update path, driven the way a user hits it: on first boot,
// Ring Onboarding persists the selected channel, the backend compares the
// running version against a release served by a real HTTP stub, and the
// Update Center native popup dialog hands the asset to the preload bridge, which
// downloads it into the userData updates staging folder.
//
// The stub stands in for the release host (an external service), never for
// the code under test: the endpoints, the Update Center modals, and the IPC
// bridge all run for real. `LUKER_DESKTOP_SKIP_OPEN_INSTALLER` keeps the
// download from actually handing a file to the OS installer.

import { test, expect } from '../../harness/playwright.js';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startReleaseStub } from '../_lib/releaseStub.js';
import { launchLukerDesktop } from '../_lib/desktop.js';
import { awaitMainUI } from '../_lib/page.js';
import { markOnboarded } from '../_lib/fixtures.js';

// Cases 1–4 share one desktop instance in sequence: onboarding sets the ring
// and opens Update Center, confirming downloads the installer, and relaunching
// proves both staged installer cleanup and persisted-ring direct prompt.
test.describe.configure({ mode: 'serial' });

const DESKTOP_OS = process.platform === 'win32' ? 'win' : 'mac';
const DESKTOP_EXT = process.platform === 'win32' ? '.exe' : '.dmg';
const ASSET_NAME = `Luker-9.9.9-${DESKTOP_OS}-${process.arch}${DESKTOP_EXT}`;
const ASSET_BYTES = 'luker-desktop-update-payload';
const RELEASE_NOTES_HEADING = 'Desktop Highlights';
const RELEASE_NOTES_ITEM = 'In-place installer progress in Update Center';

let stub;
let desktop;

function onboardingDialog(page) {
    return page.locator('dialog.popup.uc-dialog.uc-onboarding-dialog');
}

function updateCenterDialog(page) {
    return page.locator('dialog.popup.uc-dialog:not(.uc-onboarding-dialog)');
}

async function awaitDesktopUI(app) {
    // Pin English locale like the language selector so asserted labels remain
    // deterministic regardless of the host OS locale.
    await app.page.addInitScript(() => { localStorage.setItem('language', 'en'); });
    await awaitMainUI(app.page, app.baseURL);
}

async function confirmRingOnboarding(page) {
    const onboarding = onboardingDialog(page);
    await expect(onboarding).toBeVisible({ timeout: 30_000 });
    await expect(onboarding.locator('[data-ring="prerelease"]')).toHaveAttribute('aria-checked', 'true');
    await onboarding.locator('button.popup-btn.is-primary').click();
    await expect(onboarding).toHaveCount(0, { timeout: 10_000 });
}

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    stub = await startReleaseStub({
        tag: '9.9.9',
        body: `## ${RELEASE_NOTES_HEADING}\n- ${RELEASE_NOTES_ITEM}`,
        assets: [{ name: ASSET_NAME, url: `/download/${ASSET_NAME}`, size: Buffer.byteLength(ASSET_BYTES) }],
        assetBody: ASSET_BYTES,
    });
    desktop = await launchLukerDesktop({
        scope,
        scenarioId: 'update-prompt',
        extraEnv: {
            LUKER_GITHUB_API_BASE: stub.baseURL,
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
        },
    });
    markOnboarded({ dataRoot: desktop.dataRoot });
    await awaitDesktopUI(desktop);
});

test.afterAll(async () => {
    await desktop?.close();
    await stub?.stop();
});

test('first launch confirms ring onboarding and shows Desktop Update Center with release notes', async () => {
    await confirmRingOnboarding(desktop.page);

    const dialog = updateCenterDialog(desktop.page);
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.locator('.uc-title')).toHaveText('Update Available');
    await expect(dialog.locator('.uc-env-shell')).toHaveText('Desktop');
    await expect(dialog.locator('.uc-callout.is-warn')).toHaveCount(0);
    await expect(dialog.locator('.uc-range-pill')).toContainText('→ v9.9.9');
    await expect(dialog.locator('.uc-release-card')).toContainText(RELEASE_NOTES_HEADING);
    await expect(dialog.locator('.uc-release-card')).toContainText(RELEASE_NOTES_ITEM);
    await expect(dialog.locator('.uc-asset-row')).toContainText(ASSET_NAME);
    await expect(dialog.locator('.popup-foot button.popup-btn.is-primary')).toHaveText('Download and Install');
});

test('clicking Download and Install downloads the installer and shows in-place completion state', async () => {
    const dialog = updateCenterDialog(desktop.page);
    await dialog.locator('.popup-foot button.popup-btn.is-primary').click();

    const destination = join(desktop.userData, 'updates', ASSET_NAME);
    await expect.poll(() => existsSync(destination), { timeout: 30_000 }).toBe(true);
    expect(readFileSync(destination)).toEqual(Buffer.from(ASSET_BYTES));

    await expect(dialog.locator('.uc-title')).toHaveText('Update Complete');
    await expect(dialog.locator('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '100');
    await expect(dialog.locator('.uc-callout.is-ok')).toContainText('Installer downloaded and opened.');
});

test('relaunch clears the staged installer and opens Update Center directly without onboarding', async () => {
    const destination = join(desktop.userData, 'updates', ASSET_NAME);
    expect(existsSync(destination)).toBe(true);

    // The OS owns the installer once handed over, so userData/updates is staging
    // only and the next launch drops leftover files while keeping the saved ring.
    await desktop.relaunch();
    await awaitDesktopUI(desktop);

    expect(existsSync(destination)).toBe(false);
    await expect(onboardingDialog(desktop.page)).toHaveCount(0);

    const dialog = updateCenterDialog(desktop.page);
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.locator('.uc-title')).toHaveText('Update Available');
    await expect(dialog.locator('select.uc-ring-select')).toHaveValue('prerelease');
    await expect(dialog.locator('.popup-foot button.popup-btn.is-primary')).toHaveText('Download and Install');
});

test('the shell reports how it was installed', async () => {
    expect(await desktop.page.evaluate(() => window.LukerDesktop.installFlavour)).toBe('');
});

test('a failing asset download surfaces error in-place with Retry and leaves zero partial files', async ({ resources }) => {
    stub.setAssetStatus(404);
    const failing = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'update-failure',
        extraEnv: {
            LUKER_GITHUB_API_BASE: stub.baseURL,
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
        },
    });
    try {
        markOnboarded({ dataRoot: failing.dataRoot });
        await awaitDesktopUI(failing);
        await confirmRingOnboarding(failing.page);

        const dialog = updateCenterDialog(failing.page);
        await expect(dialog).toBeVisible({ timeout: 30_000 });
        await dialog.locator('.popup-foot button.popup-btn.is-primary').click();

        await expect(dialog.locator('.uc-title')).toHaveText('Update Failed', { timeout: 30_000 });
        await expect(dialog.locator('.uc-callout.is-danger')).toContainText('Update Failed');
        await expect(dialog.locator('.uc-callout.is-danger')).toContainText(/404/);
        await expect(dialog.locator('.popup-foot button.popup-btn.is-primary')).toHaveText('Retry');

        const updatesDir = join(failing.userData, 'updates');
        expect(existsSync(join(updatesDir, ASSET_NAME))).toBe(false);
        expect(existsSync(updatesDir) ? readdirSync(updatesDir) : []).toEqual([]);

        // Restoring the stub and clicking Retry recovers in the same Update Center dialog.
        stub.setAssetStatus(200);
        await dialog.locator('.popup-foot button.popup-btn.is-primary').click();
        await expect(dialog.locator('.uc-title')).toHaveText('Update Complete', { timeout: 30_000 });
        await expect(dialog.locator('.uc-callout.is-ok')).toContainText('Installer downloaded and opened.');
        expect(readFileSync(join(updatesDir, ASSET_NAME))).toEqual(Buffer.from(ASSET_BYTES));
    } finally {
        await failing.close();
    }
});

test('a release with no asset for this platform offers Open Release Page and opens the release URL', async ({ resources }) => {
    stub.setAssets([{
        name: 'Luker-9.9.9-linux-x86_64.AppImage',
        url: '/download/Luker-9.9.9-linux-x86_64.AppImage',
        size: Buffer.byteLength(ASSET_BYTES),
    }]);
    stub.setAssetStatus(200);

    const noAsset = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'update-no-asset',
        extraEnv: {
            LUKER_GITHUB_API_BASE: stub.baseURL,
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            LUKER_DESKTOP_SKIP_OPEN_EXTERNAL: '1',
        },
    });
    try {
        markOnboarded({ dataRoot: noAsset.dataRoot });
        await awaitDesktopUI(noAsset);
        await confirmRingOnboarding(noAsset.page);

        const dialog = updateCenterDialog(noAsset.page);
        await expect(dialog).toBeVisible({ timeout: 30_000 });
        await expect(dialog.locator('.uc-asset-row')).toHaveCount(0);

        const primaryBtn = dialog.locator('.popup-foot button.popup-btn.is-primary');
        await expect(primaryBtn).toHaveText('Open Release Page');
        await primaryBtn.click();

        const releasePageUrl = `${stub.baseURL}/releases/tag/9.9.9`;
        await expect.poll(() => noAsset.electronApp.evaluate(() => globalThis.__lukerExternalOpens ?? []))
            .toEqual([releasePageUrl]);
        expect(existsSync(join(noAsset.userData, 'updates', ASSET_NAME))).toBe(false);
    } finally {
        await noAsset.close();
    }
});

test('replacing a running bundle in place shows the restart completion message', async ({ resources }) => {
    stub.setAssets([{ name: ASSET_NAME, url: `/download/${ASSET_NAME}`, size: Buffer.byteLength(ASSET_BYTES) }]);
    stub.setAssetStatus(200);

    const bundleDir = (await resources.directory('desktop bundle update')).path;
    const bundlePath = join(bundleDir, 'Luker-9.9.9-linux-x86_64.AppImage');
    writeFileSync(bundlePath, 'the bundle that is currently running');

    const appimage = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'update-appimage',
        extraEnv: {
            LUKER_GITHUB_API_BASE: stub.baseURL,
            LUKER_DESKTOP_SKIP_OPEN_INSTALLER: '1',
            APPIMAGE: bundlePath,
        },
    });
    try {
        markOnboarded({ dataRoot: appimage.dataRoot });
        await awaitDesktopUI(appimage);
        await confirmRingOnboarding(appimage.page);

        const dialog = updateCenterDialog(appimage.page);
        await expect(dialog).toBeVisible({ timeout: 30_000 });
        await dialog.locator('.popup-foot button.popup-btn.is-primary').click();

        await expect(dialog.locator('.uc-title')).toHaveText('Update Complete', { timeout: 30_000 });
        await expect(dialog.locator('.uc-callout.is-ok'))
            .toHaveText('Application file replaced. Restart Luker to use the new version.');
        expect(readFileSync(bundlePath)).toEqual(Buffer.from(ASSET_BYTES));
    } finally {
        await appimage.close();
    }
});
