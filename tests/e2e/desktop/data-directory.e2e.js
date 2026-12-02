import { test, expect } from '../../harness/playwright.js';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { awaitMainUI } from '../_lib/page.js';
import { accountWindow, openAccountTab } from '../_lib/account-window.js';
import { materializeSeed } from '../../harness/seed.js';
import { directoryIdentity } from '../../../desktop-app/data-location.js';
import { launchLukerDesktop, spawnLukerDesktop } from '../_lib/desktop.js';

// Each test launches Electron against default port probing (8000+); serialize
// within this file so concurrent workers do not race on the same probed port.
test.describe.configure({ mode: 'serial' });

const SEED_CONFIG = resolve(import.meta.dirname, '../../../default/config.yaml');

async function seedDataInto(scope, dirPath) {
    const seeded = await materializeSeed(scope, { settingsOverrides: { firstRun: false, power_user: { auto_connect: false } } });
    renameSync(seeded.dataRoot, resolve(dirPath, 'data'));
}

test('a pointer target is used at startup and shown in Storage', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-pointer-default');
    const targetDirReceipt = await resources.directory('desktop-pointer-target');
    const defaultDir = defaultDirReceipt.path;
    const targetDir = targetDirReceipt.path;
    writeFileSync(resolve(defaultDir, 'data-location.json'), JSON.stringify({ version: 1, userData: targetDir }));
    await seedDataInto(resources, targetDir);

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'pointer-target',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(d.page, d.baseURL);
        await openAccountTab(d.page, 'storage');
        await expect(accountWindow(d.page)).toContainText(targetDir);
        expect(existsSync(resolve(targetDir, 'data', 'luker-boot.log'))).toBe(true);
    } finally {
        await d.close();
    }
});

test('a missing data directory stops startup and exits on request', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-missing-default');
    const defaultDir = defaultDirReceipt.path;
    writeFileSync(resolve(defaultDir, 'data-location.json'), JSON.stringify({
        version: 1, userData: resolve(defaultDir, 'missing-target'),
    }));
    const d = await spawnLukerDesktop({
        scope: resources,
        defaultUserData: defaultDirReceipt,
        extraEnv: { LUKER_DESKTOP_TEST_LOCATION_DIALOG: 'quit' },
    });
    try {
        await d.waitForExit();
        expect(existsSync(resolve(defaultDir, 'missing-target', 'data'))).toBe(false);
    } finally {
        await d.stop();
    }
});

test('changing to an existing Luker folder adopts it', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-adopt-default');
    const targetDirReceipt = await resources.directory('desktop-adopt-target');
    const defaultDir = defaultDirReceipt.path;
    const targetDir = targetDirReceipt.path;
    await seedDataInto(resources, defaultDir);
    writeFileSync(resolve(defaultDir, 'config.yaml'), readFileSync(SEED_CONFIG));
    writeFileSync(resolve(targetDir, 'config.yaml'), readFileSync(SEED_CONFIG));
    await seedDataInto(resources, targetDir);

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'adopt',
        defaultUserData: defaultDirReceipt,
        seed: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await awaitMainUI(d.page, d.baseURL);
        await openAccountTab(d.page, 'storage');
        await d.electronApp.evaluate(({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
            dialog.showMessageBox = async () => ({ response: 0 });
        }, targetDir);
        await accountWindow(d.page).locator('[data-act="data-dir-change"]').click();
        await d.waitForExit();
        const pointer = JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8'));
        expect(pointer).toEqual({ version: 1, userData: targetDir });
        expect(existsSync(resolve(defaultDir, 'data'))).toBe(true);
    } finally {
        await d.close();
    }
});

test('the data directory is read-only when the launch environment sets it', async ({ resources }) => {
    const d = await launchLukerDesktop({ scope: resources, scenarioId: 'env-locked' });
    try {
        await awaitMainUI(d.page, d.baseURL);
        await openAccountTab(d.page, 'storage');
        await expect(accountWindow(d.page)).toContainText(d.userData);
        await expect(accountWindow(d.page).locator('[data-act="data-dir-change"]')).toBeDisabled();
    } finally {
        await d.close();
    }
});

test('changing to an empty folder writes a pending move', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-move-default');
    const targetDirReceipt = await resources.directory('desktop-move-target');
    const defaultDir = defaultDirReceipt.path;
    const targetDir = targetDirReceipt.path;
    await seedDataInto(resources, defaultDir);
    writeFileSync(resolve(defaultDir, 'config.yaml'), readFileSync(SEED_CONFIG));

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'move-pending',
        defaultUserData: defaultDirReceipt,
        seed: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await awaitMainUI(d.page, d.baseURL);
        await openAccountTab(d.page, 'storage');
        await d.electronApp.evaluate(({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
            dialog.showMessageBox = async () => ({ response: 0 });
        }, targetDir);
        await accountWindow(d.page).locator('[data-act="data-dir-change"]').click();
        await d.waitForExit();
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8'))).toEqual({
            version: 1,
            userData: defaultDir,
            pendingMoveTo: targetDir,
            pendingMoveToIdentity: directoryIdentity(targetDir),
        });
    } finally {
        await d.close();
    }
});

test('a pending move migrates data and cleans the old folder after the new server starts', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-move-default');
    const sourceParentReceipt = await resources.directory('desktop-move-source-root');
    const targetDirReceipt = await resources.directory('desktop-move-target');
    const defaultDir = defaultDirReceipt.path;
    const sourceDir = resolve(sourceParentReceipt.path, 'source');
    mkdirSync(sourceDir);
    const targetDir = targetDirReceipt.path;
    await seedDataInto(resources, sourceDir);
    writeFileSync(resolve(sourceDir, 'config.yaml'), readFileSync(SEED_CONFIG));
    writeFileSync(resolve(sourceDir, 'http-auth.json'), JSON.stringify({ '127.0.0.1:8000:': { username: 'u', password: 'p' } }));
    mkdirSync(resolve(sourceDir, 'Cache'));
    writeFileSync(resolve(defaultDir, 'data-location.json'), JSON.stringify({
        version: 1,
        userData: sourceDir,
        pendingMoveTo: targetDir,
        pendingMoveToIdentity: directoryIdentity(targetDir),
    }));

    const first = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'move-migrate',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForWindow: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await first.waitForExit();
        expect(existsSync(resolve(targetDir, 'data'))).toBe(true);
        expect(existsSync(resolve(targetDir, 'config.yaml'))).toBe(true);
        expect(existsSync(resolve(targetDir, 'http-auth.json'))).toBe(true);
        expect(existsSync(resolve(targetDir, 'Cache'))).toBe(false);
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8'))).toEqual({
            version: 1, userData: targetDir, pendingDeleteFrom: sourceDir,
        });
    } finally {
        await first.close();
    }

    const second = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'move-final',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(second.page, second.baseURL);
        await expect.poll(() => existsSync(sourceDir), { timeout: 15_000 }).toBe(false);
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: targetDir });
    } finally {
        await second.close();
    }
});

test('the old folder stays when the new backend fails to start', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-cleanup-default');
    const sourceDirReceipt = await resources.directory('desktop-cleanup-source');
    const targetDirReceipt = await resources.directory('desktop-cleanup-target');
    const defaultDir = defaultDirReceipt.path;
    const sourceDir = sourceDirReceipt.path;
    const targetDir = targetDirReceipt.path;
    mkdirSync(resolve(sourceDir, 'data'), { recursive: true });
    mkdirSync(resolve(targetDir, 'data'), { recursive: true });
    writeFileSync(resolve(sourceDir, 'data', 'keep.txt'), 'keep');
    writeFileSync(resolve(targetDir, 'config.yaml'), 'storage: [\n');
    writeFileSync(resolve(defaultDir, 'data-location.json'), JSON.stringify({
        version: 1, userData: targetDir, pendingDeleteFrom: sourceDir,
    }));

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'cleanup-failure',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await expect(d.page.locator('body')).toContainText(resolve(targetDir, 'data', 'luker-boot.log'));
        expect(existsSync(resolve(sourceDir, 'data', 'keep.txt'))).toBe(true);
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')).pendingDeleteFrom)
            .toBe(sourceDir);
    } finally {
        await d.close();
    }
});

test('a missing data directory can be recovered by choosing another folder', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-recover-default');
    const targetDirReceipt = await resources.directory('desktop-recover-target');
    const defaultDir = defaultDirReceipt.path;
    const targetDir = targetDirReceipt.path;
    await seedDataInto(resources, targetDir);
    writeFileSync(resolve(targetDir, 'config.yaml'), readFileSync(SEED_CONFIG));
    writeFileSync(resolve(defaultDir, 'data-location.json'), JSON.stringify({
        version: 1, userData: resolve(defaultDir, 'missing-target'),
    }));
    const d = await spawnLukerDesktop({
        scope: resources,
        defaultUserData: defaultDirReceipt,
        extraEnv: {
            LUKER_DESKTOP_TEST_LOCATION_DIALOG: 'choose',
            LUKER_DESKTOP_TEST_LOCATION_DIRECTORY: targetDir,
            LUKER_DESKTOP_TEST_LOCATION_CONFIRM: '1',
            LUKER_DESKTOP_TEST_NO_RELAUNCH: '1',
        },
    });
    try {
        await d.waitForExit();
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: targetDir });
    } finally {
        await d.stop();
    }
});

test('fresh launch opens first-run setup and closing without confirming leaves default directory untouched', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-close');
    const defaultDir = defaultDirReceipt.path;
    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-close',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await expect(d.page.locator('#first-run-start')).toBeEnabled();
        await d.page.close();
        await d.waitForExit();
        expect(readdirSync(defaultDir)).toEqual([]);
    } finally {
        await d.close();
    }
});

test('first-run setup rejects invalid folders inline and resets to default', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-invalid-default');
    const unrelatedDirReceipt = await resources.directory('desktop-first-run-invalid-target');
    const defaultDir = defaultDirReceipt.path;
    const unrelatedDir = unrelatedDirReceipt.path;
    writeFileSync(resolve(unrelatedDir, 'notes.txt'), 'not a luker folder');

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-invalid',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await d.electronApp.evaluate(({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
        }, unrelatedDir);
        await d.page.locator('#first-run-change').click();
        await expect(d.page.locator('#data-dir-path')).toHaveText(unrelatedDir);
        await expect(d.page.locator('#first-run-error')).toBeVisible();
        await expect(d.page.locator('#first-run-start')).toBeDisabled();

        await d.page.locator('#first-run-reset').click();
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await expect(d.page.locator('#first-run-error')).toBeHidden();
        await expect(d.page.locator('#first-run-start')).toBeEnabled();
    } finally {
        await d.close();
    }
});

test('first-run setup chooses an empty custom folder without leaving cache in the default directory', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-custom-default');
    const targetDirReceipt = await resources.directory('desktop-first-run-custom-target');
    const defaultDir = defaultDirReceipt.path;
    const targetDir = targetDirReceipt.path;

    const first = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-custom-choose',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await expect(first.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await first.electronApp.evaluate(({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
        }, targetDir);
        await first.page.locator('#first-run-change').click();
        await expect(first.page.locator('#data-dir-path')).toHaveText(targetDir);
        await expect(first.page.locator('#first-run-status')).toHaveAttribute('data-mode', 'empty');
        await first.page.locator('#first-run-start').click();
        await first.waitForExit();
        expect(readdirSync(defaultDir)).toEqual(['data-location.json']);
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: targetDir });
    } finally {
        await first.close();
    }

    const second = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-custom-boot',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(second.page, second.baseURL);
        await openAccountTab(second.page, 'storage');
        await expect(accountWindow(second.page)).toContainText(targetDir);
        expect(existsSync(resolve(targetDir, 'data', 'luker-boot.log'))).toBe(true);
        expect(readdirSync(defaultDir)).toEqual(['data-location.json']);
    } finally {
        await second.close();
    }
});

test('first-run setup adopts an existing Luker data folder', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-adopt-default');
    const existingDirReceipt = await resources.directory('desktop-first-run-adopt-target');
    const defaultDir = defaultDirReceipt.path;
    const existingDir = existingDirReceipt.path;
    await seedDataInto(resources, existingDir);
    writeFileSync(resolve(existingDir, 'config.yaml'), readFileSync(SEED_CONFIG));
    writeFileSync(resolve(existingDir, 'data', 'sentinel.txt'), 'preserved-across-adopt');

    const first = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-adopt-choose',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await expect(first.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await first.electronApp.evaluate(({ dialog }, target) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
        }, existingDir);
        await first.page.locator('#first-run-change').click();
        await expect(first.page.locator('#data-dir-path')).toHaveText(existingDir);
        await expect(first.page.locator('#first-run-status')).toHaveAttribute('data-mode', 'adopt');
        await expect(first.page.locator('#first-run-start')).toBeEnabled();
        await first.page.locator('#first-run-start').click();
        await first.waitForExit();
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: existingDir });
    } finally {
        await first.close();
    }

    const second = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-adopt-boot',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(second.page, second.baseURL);
        expect(readFileSync(resolve(existingDir, 'data', 'sentinel.txt'), 'utf8')).toBe('preserved-across-adopt');
    } finally {
        await second.close();
    }
});

test('existing default directory without a pointer skips first-run setup', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-skip-existing');
    const defaultDir = defaultDirReceipt.path;
    await seedDataInto(resources, defaultDir);
    writeFileSync(resolve(defaultDir, 'config.yaml'), readFileSync(SEED_CONFIG));

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-skip-existing',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(d.page, d.baseURL);
        expect(existsSync(resolve(defaultDir, 'data-location.json'))).toBe(false);
    } finally {
        await d.close();
    }
});

test('second launch while first-run setup is open exits via single-instance lock', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-single-instance');
    const defaultDir = defaultDirReceipt.path;
    const first = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-single-instance',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(first.page.locator('#data-dir-path')).toHaveText(defaultDir);
        const second = await spawnLukerDesktop({
            scope: resources,
            defaultUserData: defaultDirReceipt,
        });
        try {
            await second.waitForExit();
        } finally {
            await second.stop();
        }
        await expect(first.page.locator('#data-dir-path')).toHaveText(defaultDir);
    } finally {
        await first.close();
    }
});

test('first-run confirm rejects relative path and leaves no pointer', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-relative');
    const defaultDir = defaultDirReceipt.path;
    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-relative',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        const result = await d.page.evaluate(() => window.LukerFirstRun.confirm('relative/path'));
        expect(result).toEqual({ ok: false, error: expect.any(String) });
        expect(existsSync(resolve(defaultDir, 'data-location.json'))).toBe(false);
    } finally {
        await d.close();
    }
});

test('first-run setup confirms the default directory and skips setup on relaunch', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-default-confirm');
    const defaultDir = defaultDirReceipt.path;

    const first = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-default-choose',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await expect(first.page.locator('#data-dir-path')).toHaveText(defaultDir);
        await first.page.locator('#first-run-start').click();
        await first.waitForExit();
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: defaultDir });
    } finally {
        await first.close();
    }

    const second = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-default-boot',
        defaultUserData: defaultDirReceipt,
        seed: false,
    });
    try {
        await awaitMainUI(second.page, second.baseURL);
        expect(existsSync(resolve(defaultDir, 'data', 'luker-boot.log'))).toBe(true);
    } finally {
        await second.close();
    }
});

test('first-run confirm removes a newly created target directory if writing the pointer fails', async ({ resources }) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const defaultDirReceipt = await resources.directory('desktop-first-run-rollback-default');
    const parentDirReceipt = await resources.directory('desktop-first-run-rollback-parent');
    const defaultDir = defaultDirReceipt.path;
    const newTarget = resolve(parentDirReceipt.path, 'brand-new-dir');

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-rollback',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        chmodSync(defaultDir, 0o500);
        try {
            const result = await d.page.evaluate(target => window.LukerFirstRun.confirm(target), newTarget);
            expect(result).toEqual({ ok: false, error: expect.any(String) });
            expect(existsSync(newTarget)).toBe(false);
        } finally {
            chmodSync(defaultDir, 0o700);
        }
    } finally {
        await d.close();
    }
});

test('browsing for a folder during first-run setup does not switch the Start button label to Starting', async ({ resources }) => {
    const defaultDirReceipt = await resources.directory('desktop-first-run-browse-label');
    const defaultDir = defaultDirReceipt.path;

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-browse-label',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        const startLabelBefore = await d.page.locator('#first-run-start').textContent();
        await d.electronApp.evaluate(({ dialog }) => {
            dialog.showOpenDialog = () => new Promise((resolveDialog) => {
                globalThis.__resolveFirstRunBrowse = resolveDialog;
            });
        });
        await d.page.locator('#first-run-change').click();
        await expect(d.page.locator('#first-run-start')).toBeDisabled();
        await expect(d.page.locator('#first-run-start')).toHaveText(startLabelBefore);
        await d.electronApp.evaluate(() => {
            globalThis.__resolveFirstRunBrowse?.({ canceled: true, filePaths: [] });
        });
        await expect(d.page.locator('#first-run-start')).toBeEnabled();
    } finally {
        await d.close();
    }
});

test('first-run setup keeps Start retryable after a transient confirm failure on the default path', async ({ resources }) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const defaultDirReceipt = await resources.directory('desktop-first-run-retry-confirm');
    const defaultDir = defaultDirReceipt.path;

    const d = await launchLukerDesktop({
        scope: resources,
        scenarioId: 'first-run-retry-confirm',
        defaultUserData: defaultDirReceipt,
        seed: false,
        waitForSettle: false,
        extraEnv: { LUKER_DESKTOP_TEST_NO_RELAUNCH: '1' },
    });
    try {
        await expect(d.page.locator('#data-dir-path')).toHaveText(defaultDir);
        chmodSync(defaultDir, 0o500);
        try {
            await d.page.locator('#first-run-start').click();
            await expect(d.page.locator('#first-run-error')).toBeVisible();
            await expect(d.page.locator('#first-run-start')).toBeEnabled();
        } finally {
            chmodSync(defaultDir, 0o700);
        }
        await d.page.locator('#first-run-start').click();
        await d.waitForExit();
        expect(JSON.parse(readFileSync(resolve(defaultDir, 'data-location.json'), 'utf8')))
            .toEqual({ version: 1, userData: defaultDir });
    } finally {
        await d.close();
    }
});
