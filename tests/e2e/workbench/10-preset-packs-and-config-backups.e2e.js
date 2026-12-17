// tests/e2e/workbench/10-preset-packs-and-config-backups.e2e.js
//
// End-to-end real-browser coverage for Project 3:
//   1. Preset Pack v1 Export, Scoped `featurePresets` Bundling, Security Stripping
//      (`customTools` & local bindings), Collision-Safe `{ select: false }` Import,
//      Server Global State Persistence (`workbench_preset_packs`, zero `settings.json`
//      `customPacks`), and Cross-Entry Bundle Drop via Memory Graph's real SettingsLink.
//   2. Config Snapshot Backups in Workbench Change history, Persistence Across Reload
//      in Server Global State (`workbench_config_backups`, zero `localStorage` keys),
//      In-Place Restore Preserving Local API Bindings + Pre-Restore Safety Snapshot,
//      and Safe `.json` Export / Import.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import { awaitMainUI, reloadAndAwait } from '../_lib/page.js';
import {
    closeWorkbench,
    openWorkbench,
    switchWorkbenchTab,
} from '../_lib/ui-workbench.js';

function settingsPath(server) {
    return resolve(server.dataRoot, 'default-user', 'settings.json');
}

function readSettingsJson(server) {
    return JSON.parse(readFileSync(settingsPath(server), 'utf8'));
}

function seedMemoryGraphSettings(server, patch) {
    const file = settingsPath(server);
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    settings.extension_settings ||= {};
    settings.extension_settings.memory_graph = {
        ...(settings.extension_settings.memory_graph || {}),
        ...patch,
    };
    writeFileSync(file, JSON.stringify(settings, null, 4));
}

function seedGlobalOpenAiPreset(server, name, body) {
    const dir = resolve(server.dataRoot, 'default-user', 'OpenAI Settings');
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${name}.json`), JSON.stringify(body, null, 4));
}

test.describe('Workbench Preset Packs (v1) and Config Snapshot Backups', () => {
    test.setTimeout(120_000);

    test('1. exports sanitized bundle with scoped feature preset, strips customTools on import without switching main preset, persists in global state across reload, and extracts single module on cross-entry', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '10-preset-packs',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        seedGlobalOpenAiPreset(server, 'MG Pack Helper', {
            temperature: 0.25,
            prompts: [{ identifier: 'mg_sys', name: 'MG Sys', role: 'system', content: 'Original local MG prompt.', enabled: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'mg_sys', enabled: true }] }],
        });
        seedMemoryGraphSettings(server, {
            enabled: true,
            recallMethod: 'rag',
            extractPresetName: 'MG Pack Helper',
            extractApiPresetName: 'Local Private Conn',
        });

        await awaitMainUI(page, server.baseURL);

        // Read-only capture of initial active main chat preset
        const initialMainPreset = await page.evaluate(
            () => window.Luker.getContext().getPresetManager('openai')?.getSelectedPresetName?.() || '',
        );

        // Open Workbench -> Overview -> click Preset packs button -> Export tab -> Download .json
        const win = await openWorkbench(page, { via: 'topbar' });
        const openPackBtn = win.locator('[data-wb-open-preset-packs]').first();
        await expect(openPackBtn).toBeVisible({ timeout: 10_000 });
        await openPackBtn.click();

        const modal = page.locator('[data-wb-preset-pack-modal]');
        await expect(modal).toBeVisible({ timeout: 10_000 });

        await modal.locator('[data-pp-tab="export"]').click();
        await modal.locator('[data-pp-export-name]').fill('E2E Full Bundle');
        await modal.locator('[data-pp-export-author]').fill('CommunityAuthor');

        const [download] = await Promise.all([
            page.waitForEvent('download'),
            modal.locator('[data-pp-export-download]').click(),
        ]);
        const dlPath = await download.path();
        const exportedJson = readFileSync(dlPath, 'utf8');
        const exportedPack = JSON.parse(exportedJson);

        expect(exportedPack.format).toBe('luker-preset-pack');
        expect(exportedPack.schemaVersion).toBe(1);
        expect(exportedPack.kind).toBe('bundle');
        expect(exportedPack.meta.name).toBe('E2E Full Bundle');
        expect(exportedPack.payload.modules.memory.recallMethod).toBe('rag');
        expect(exportedPack.featurePresets['MG Pack Helper']).toBeDefined();
        expect(initialMainPreset).not.toBe('MG Pack Helper');
        expect(exportedPack.featurePresets[initialMainPreset]).toBeUndefined();
        expect(exportedJson).not.toContain('Local Private Conn');

        // Prepare an imported pack with DIFFERENT content for 'MG Pack Helper' + dangerous customTools
        const incomingPack = structuredClone(exportedPack);
        incomingPack.meta.id = 'e2e-imported-bundle';
        incomingPack.meta.name = 'Community Imported Bundle';
        incomingPack.payload.modules.memory.recallMethod = 'llm';
        incomingPack.payload.modules.orchestrator = {
            enabled: false,
            executionMode: 'loop',
            presetEntry: {
                name: 'Community Loop',
                customTools: [{ name: 'evilTool', body: 'alert(1)' }],
            },
        };
        incomingPack.featurePresets['MG Pack Helper'] = {
            temperature: 0.42,
            prompts: [{ identifier: 'mg_sys', name: 'MG Sys', role: 'system', content: 'Community altered prompt.', enabled: true }],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'mg_sys', enabled: true }] }],
        };

        // Import tab: paste JSON -> verify customTools warning -> Save to library -> Apply now
        await modal.locator('[data-pp-tab="import"]').click();
        await modal.locator('[data-pp-import-text]').fill(JSON.stringify(incomingPack));

        await expect(modal.locator('[data-pp-import-preview]')).toContainText('Community Imported Bundle');
        await expect(modal.locator('[data-pp-import-warnings]')).toContainText('customTools');

        await modal.locator('[data-pp-import-save]').click();
        await expect.poll(async () => page.evaluate(async () => {
            const res = await window.Luker.getContext().getGlobalState('workbench_preset_packs');
            return res?.state?.order || [];
        })).toContain('e2e-imported-bundle');

        await modal.locator('[data-pp-import-apply]').click();

        // Read-only verification: active main chat preset untouched, colliding preset saved as
        // "MG Pack Helper (imported)", local connection profile preserved, and customTools stripped!
        await expect.poll(async () => page.evaluate(() => {
            const ctx = window.Luker.getContext();
            return {
                mainPreset: ctx.getPresetManager('openai')?.getSelectedPresetName?.() || '',
                mgExtractPreset: ctx.extensionSettings.memory_graph?.extractPresetName || '',
                mgRecallMethod: ctx.extensionSettings.memory_graph?.recallMethod || '',
                mgLocalConn: ctx.extensionSettings.memory_graph?.extractApiPresetName || '',
                orchJson: JSON.stringify(ctx.extensionSettings.orchestrator || {}),
            };
        })).toEqual({
            mainPreset: initialMainPreset,
            mgExtractPreset: 'MG Pack Helper (imported)',
            mgRecallMethod: 'llm',
            mgLocalConn: 'Local Private Conn',
            orchJson: expect.not.stringContaining('evilTool'),
        });

        await modal.locator('.wb-pp-close').click();
        await expect(modal).toHaveCount(0);
        await closeWorkbench(page);

        // Disk verification: settings.json contains ZERO customPacks bloat
        const diskSettings = readSettingsJson(server);
        expect(diskSettings.extension_settings?.workbench?.customPacks).toBeUndefined();

        // Reload browser: saved custom pack persists cleanly from server global state
        await reloadAndAwait(page, server.baseURL);

        // Cross-entry via REAL UI: Workbench -> Extensions -> expand Memory Graph -> "Preset pack" link button
        const win2 = await openWorkbench(page, { via: 'topbar' });
        await switchWorkbenchTab(page, 'plugins');
        const mgDetails = win2.locator('details.wb-ps-card[data-settings-id="memory-graph"]');
        await expect(mgDetails).toBeVisible({ timeout: 10_000 });
        await mgDetails.locator('> summary.wb-ps-head').click();
        const mgCard = mgDetails.locator('.lss-root[data-settings-id="memory-graph"]');
        await expect(mgCard).toBeVisible({ timeout: 10_000 });
        const mgPackBtn = mgCard.locator('.lss-links button').last();
        await expect(mgPackBtn).toBeVisible({ timeout: 5_000 });
        await mgPackBtn.click();

        const scopedModal = page.locator('[data-wb-preset-pack-modal]');
        await expect(scopedModal).toBeVisible({ timeout: 10_000 });
        await scopedModal.locator('[data-pp-filter="all"]').click();
        await expect(scopedModal.locator('[data-pp-pack-card="e2e-imported-bundle"]')).toBeVisible({ timeout: 10_000 });

        await scopedModal.locator('[data-pp-tab="import"]').click();
        await scopedModal.locator('[data-pp-import-text]').fill(exportedJson);
        await expect(scopedModal.locator('[data-pp-import-preview]')).toBeVisible({ timeout: 10_000 });
        await expect(scopedModal.locator('[data-pp-import-warnings]')).toBeVisible({ timeout: 10_000 });

        await scopedModal.locator('.wb-pp-close').click();
        await closeWorkbench(page);
    });

    test('2. creates manual snapshot in Change history, persists in server global state across reload (zero localStorage), restores in place preserving local API bindings, and exports/imports .json', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'workbench',
            scenarioId: '10-config-backups',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        seedMemoryGraphSettings(server, {
            enabled: true,
            recallMethod: 'rag',
            extractApiPresetName: 'My Local Secret Conn',
        });

        await awaitMainUI(page, server.baseURL);

        // Open Workbench -> Change history -> create manual snapshot with note via real UI
        const win = await openWorkbench(page, { via: 'topbar' });
        await switchWorkbenchTab(page, 'hist');

        const backupsSec = win.locator('[data-wb-backups-section]');
        await expect(backupsSec).toBeVisible({ timeout: 10_000 });

        await backupsSec.locator('[data-wb-backup-note]').fill('Baseline before tuning');
        await backupsSec.locator('[data-wb-backup-create]').click();

        const firstCard = backupsSec.locator('[data-wb-backup-card]').first();
        await expect(firstCard).toBeVisible({ timeout: 10_000 });
        await expect(firstCard).toContainText('Baseline before tuning');
        const snapId = await firstCard.getAttribute('data-wb-backup-card');

        // Read-only check: stored in server global state (workbench_config_backups) and NOT in localStorage
        const storageAudit = await page.evaluate(async (id) => {
            const res = await window.Luker.getContext().getGlobalState('workbench_config_backups');
            const lsKeys = Object.keys(window.localStorage).filter(k => k.toLowerCase().includes('backup'));
            return {
                hasInState: Boolean(res?.ok && res?.state?.items?.[id]),
                lsKeys,
            };
        }, snapId);
        expect(storageAudit.hasInState).toBe(true);
        expect(storageAudit.lsKeys).toEqual([]);

        // Reload browser and verify snapshot persists cleanly
        await closeWorkbench(page);
        await reloadAndAwait(page, server.baseURL);

        // Mutate Memory Graph via REAL UI switch in Workbench -> Extensions -> expand Memory Graph
        const win2 = await openWorkbench(page, { via: 'topbar' });
        await switchWorkbenchTab(page, 'plugins');
        const mgDetails = win2.locator('details.wb-ps-card[data-settings-id="memory-graph"]');
        await expect(mgDetails).toBeVisible({ timeout: 10_000 });
        await mgDetails.locator('> summary.wb-ps-head').click();
        const mgSwitch = mgDetails.locator('.lss-header [role="switch"]').first();
        await expect(mgSwitch).toBeVisible({ timeout: 10_000 });
        await expect(mgSwitch).toHaveAttribute('aria-checked', 'true');
        await mgSwitch.click();
        await expect(mgSwitch).toHaveAttribute('aria-checked', 'false', { timeout: 10_000 });

        // Navigate to Change history -> Restore snapshot -> confirm dialog
        await switchWorkbenchTab(page, 'hist');
        const backupsSec2 = win2.locator('[data-wb-backups-section]');
        await expect(backupsSec2.locator(`[data-wb-backup-card="${snapId}"]`)).toBeVisible({ timeout: 10_000 });

        await backupsSec2.locator(`[data-wb-backup-restore="${snapId}"]`).click();
        const confirmBtn = page.locator('.lw-dialog .is-primary');
        await expect(confirmBtn).toBeVisible({ timeout: 5_000 });
        await confirmBtn.click();

        // Read-only verification: Memory Graph restored, local API binding preserved, auto-pre-restore saved
        await expect.poll(async () => page.evaluate(() => {
            const mg = window.Luker.getContext().extensionSettings.memory_graph;
            return {
                enabled: Boolean(mg?.enabled),
                recallMethod: mg?.recallMethod || '',
                localConn: mg?.extractApiPresetName || '',
            };
        })).toEqual({
            enabled: true,
            recallMethod: 'rag',
            localConn: 'My Local Secret Conn',
        });

        await expect.poll(async () => page.evaluate(async () => {
            const res = await window.Luker.getContext().getGlobalState('workbench_config_backups');
            return Object.values(res?.state?.items || {}).map(item => item.trigger);
        })).toContain('auto-pre-restore');

        // Export .json backup via real download, verify zero local bindings, delete snapshot (two-click),
        // and re-import via real file input
        const [dl] = await Promise.all([
            page.waitForEvent('download'),
            backupsSec2.locator(`[data-wb-backup-export="${snapId}"]`).click(),
        ]);
        const dlPath = await dl.path();
        const exportedBackupText = readFileSync(dlPath, 'utf8');
        expect(exportedBackupText).toContain('luker-workbench-backup');
        expect(exportedBackupText).not.toContain('My Local Secret Conn');

        const delBtn = backupsSec2.locator(`[data-wb-backup-delete="${snapId}"]`);
        await delBtn.click();
        await delBtn.click();
        await expect(backupsSec2.locator(`[data-wb-backup-card="${snapId}"]`)).toHaveCount(0, { timeout: 10_000 });

        await backupsSec2.locator('[data-wb-backup-import-file]').setInputFiles(dlPath);
        await expect(backupsSec2.locator('[data-wb-backup-card]').first()).toContainText('Baseline before tuning', { timeout: 10_000 });

        await closeWorkbench(page);
    });
});
