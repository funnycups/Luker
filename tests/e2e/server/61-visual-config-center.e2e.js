// tests/e2e/server/61-visual-config-center.e2e.js
//
// End-to-end verification of the Visual Server Config Center:
//   1. Hub displays 6 section cards and dedicated page links; searching by key
//      and English term navigates into sections with target highlighting;
//      pasting a URL into whitelistImportDomains extracts the bare host and
//      saves live while preserving config.yaml comments.
//   2. Searching a hidden child field (requestProxy.url) jumps to its parent
//      toggle (requestProxy.enabled) with inline guidance; enabling the parent
//      reveals masked password and bypass list controls.
//   3. Jumping from Server Plugins disabled banner opens extensions focused on
//      enableServerPlugins; saving a restart-required field shows restart
//      toast, pending-restart banner, inline running-vs-pending note, and
//      survives full browser reload with the Config menu badge; reverting
//      clears banner, note, and badge automatically.
//   4. Cross-section safety validation blocks unsafe saves (listen with all
//      auth off; both IPv4 and IPv6 disabled); unsaved-leave confirmation
//      preserves edits on Cancel and discards on confirm; Raw YAML edits sync
//      values and pending-restart state back into Visual Config Center.
//   5. Chinese locale search locates localized fields by Chinese terms.
//   6. Multi-user sensitive env override (LUKER_BASICAUTHUSER_PASSWORD) is
//      redacted in network JSON and DOM; non-admin gets HTTP 403 from both
//      structured config endpoints.

import { test, expect } from '../../harness/playwright.js';
import { readFileSync } from 'node:fs';

import { startServer } from '../../harness/server.js';
import { awaitMainUI, createUserViaAdminUI } from '../_lib/page.js';
import { markOnboarded } from '../_lib/fixtures.js';
import {
    accountWindow,
    answerWindowConfirm,
    openAdminPage,
    openUserManagement,
    pageHead,
    showAdminSegment,
    windowConfirm,
    windowToast,
} from '../_lib/account-window.js';
import { loginAs } from '../_lib/sync.js';
import { readCodeEditorText, replaceCodeEditorText } from '../_lib/code-editor.js';

async function fetchStructuredConfig(page) {
    return await page.evaluate(async () => {
        const csrf = await fetch('/csrf-token').then(r => r.json()).then(d => d.token);
        const res = await fetch('/api/users/config/structured/get', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
            body: '{}',
        });
        return { status: res.status, text: await res.text() };
    });
}

test.describe.serial('visual server config center', () => {
    test('covers hub, search, URL extraction, hidden-field guidance, pending-restart reload, safety validation, unsaved confirm, and raw YAML sync', async ({ page, resources }) => {
        test.setTimeout(180_000);
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'visual-config-center',
            extraConfig: { enableUserAccounts: false },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        try {
            await awaitMainUI(page, server.baseURL);

            // 1. Hub, search, import whitelist URL extraction & live comment-preserving save.
            await openAdminPage(page, 'adminConfig');
            const win = accountWindow(page);

            await expect(win.locator('[data-act="adm-cfg-section"]')).toHaveCount(6);
            await expect(win.locator('[data-act="adm-push"][data-view="adminBackups"]')).toBeVisible();
            await expect(win.locator('[data-act="adm-push"][data-view="adminBackend"]')).toBeVisible();
            await expect(win.locator('[data-act="adm-cfg-raw"]')).toBeVisible();

            const searchInput = win.locator('[data-adm-input="cfg-search"]');
            await searchInput.fill('outbound proxy');
            const proxyHit = win.locator('[data-act="adm-cfg-jump"][data-focus="requestProxy.enabled"]:not([data-hidden-target])');
            await expect(proxyHit).toBeVisible();

            await searchInput.fill('whitelistImportDomains');
            const whitelistHit = win.locator('[data-act="adm-cfg-jump"][data-section="imports"][data-focus="whitelistImportDomains"]');
            await expect(whitelistHit).toBeVisible();
            await whitelistHit.click();

            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            const whitelistField = win.locator('[data-cfg-field="whitelistImportDomains"]');
            await expect(whitelistField).toHaveClass(/\bis-highlight\b/);

            const whitelistInput = win.locator('[data-cfg-input="list-add"][data-cfg-key="whitelistImportDomains"]');
            await whitelistInput.fill('https://chub.ai/characters/test/card');
            await whitelistInput.press('Enter');
            await expect(win.locator('[data-cfg-list="whitelistImportDomains"] .dw-cfg-chip', { hasText: 'chub.ai' })).toBeVisible();

            const yamlCommentsBefore = readFileSync(server.configPath, 'utf8')
                .split('\n')
                .filter(line => /^\s*#/.test(line));
            expect(yamlCommentsBefore.length).toBeGreaterThan(0);

            const liveSaveResPromise = page.waitForResponse(
                res => res.url().includes('/api/users/config/structured/save') && res.request().method() === 'POST',
            );
            await win.locator('[data-act="adm-cfg-save"]').click();
            const liveSaveRes = await liveSaveResPromise;
            expect(liveSaveRes.status()).toBe(200);
            await expect(windowToast(page, 'Settings saved and applied immediately.')).toBeVisible();

            const yamlAfterWhitelist = readFileSync(server.configPath, 'utf8');
            for (const commentLine of yamlCommentsBefore) {
                expect(yamlAfterWhitelist).toContain(commentLine);
            }
            expect(yamlAfterWhitelist).toMatch(/-\s*chub\.ai\b/);

            const liveState = await fetchStructuredConfig(page);
            expect(liveState.status).toBe(200);
            const liveJson = JSON.parse(liveState.text);
            expect(liveJson.pendingRestart).toEqual([]);
            expect(liveJson.values.whitelistImportDomains).toContain('chub.ai');

            // 2. Search hidden child field guidance & conditional visibility.
            await pageHead(page).locator('[data-act="back"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });

            await searchInput.fill('requestProxy.url');
            const hiddenHit = win.locator('[data-act="adm-cfg-jump"][data-section="network"][data-focus="requestProxy.enabled"][data-hidden-target="requestProxy.url"]');
            await expect(hiddenHit).toBeVisible();
            await hiddenHit.click();

            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            const proxyEnabledField = win.locator('[data-cfg-field="requestProxy.enabled"]');
            await expect(proxyEnabledField).toHaveClass(/\bis-highlight\b/);
            await expect(proxyEnabledField.locator('[data-role="cfg-hidden-guide"]')).toBeVisible();
            await expect(win.locator('[data-cfg-field="requestProxy.url"]')).toHaveCount(0);
            await expect(win.locator('[data-cfg-field="requestProxy.bypass"]')).toHaveCount(0);

            await win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="requestProxy.enabled"]').click();
            await expect(proxyEnabledField.locator('[data-role="cfg-hidden-guide"]')).toHaveCount(0);
            await expect(win.locator('[data-cfg-input="password"][data-cfg-key="requestProxy.url"]')).toHaveAttribute('type', 'password');
            await expect(win.locator('[data-cfg-list="requestProxy.bypass"]')).toBeVisible();

            await win.locator('[data-act="adm-cfg-reset"]').click();
            await expect(win.locator('[data-cfg-field="requestProxy.url"]')).toHaveCount(0);

            // 3. Server Plugins shortcut, boot-snapshot pending-restart UX across reload, and revert clearing.
            await openAdminPage(page, 'adminPlugins');
            const pluginsJump = win.locator('[data-act="adm-cfg-jump"][data-section="extensions"][data-focus="enableServerPlugins"]');
            await expect(pluginsJump).toBeVisible();
            await pluginsJump.click();

            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            const pluginsField = win.locator('[data-cfg-field="enableServerPlugins"]');
            await expect(pluginsField).toHaveClass(/\bis-highlight\b/);

            const pluginsToggle = win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="enableServerPlugins"]');
            await pluginsToggle.click();
            await expect(pluginsToggle).toHaveClass(/\bon\b/);
            await win.locator('[data-act="adm-cfg-save"]').click();
            await expect(windowToast(page, 'Restart Luker to apply changes.')).toBeVisible();

            const sectionPendingBanner = win.locator('[data-role="cfg-pending-restart-banner"]');
            await expect(sectionPendingBanner).toBeVisible();
            await sectionPendingBanner.locator('[data-act="adm-cfg-pending-toggle"]').click();
            await expect(sectionPendingBanner.locator('[data-pending-key="enableServerPlugins"]')).toContainText('false → true');
            await expect(win.locator('[data-pending-note="enableServerPlugins"]')).toContainText('Running: false → After restart: true');

            // Full browser reload preserves pending-restart badge, banner, section pill, and inline note.
            await page.reload();
            await awaitMainUI(page, server.baseURL);
            await openUserManagement(page);
            await showAdminSegment(page, 'server');

            const configMenuRow = win.locator('[data-act="adm-push"][data-view="adminConfig"]');
            await expect(configMenuRow.locator('[data-role="cfg-pending-pill"]')).toHaveText('1');
            await configMenuRow.click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });
            await expect(win.locator('[data-role="cfg-pending-restart-banner"]')).toBeVisible();

            const extensionsCard = win.locator('[data-act="adm-cfg-section"][data-section="extensions"]');
            await expect(extensionsCard.locator('[data-role="cfg-section-pending"]')).toHaveText('1');
            await extensionsCard.click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            await expect(win.locator('[data-pending-note="enableServerPlugins"]')).toContainText('Running: false → After restart: true');

            // Revert enableServerPlugins back to false -> banner, note, and badges clear automatically.
            await win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="enableServerPlugins"]').click();
            await win.locator('[data-act="adm-cfg-save"]').click();
            await expect(windowToast(page)).toBeVisible();
            await expect(win.locator('[data-role="cfg-pending-restart-banner"]')).toHaveCount(0);
            await expect(win.locator('[data-pending-note="enableServerPlugins"]')).toHaveCount(0);

            await pageHead(page).locator('[data-act="back"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });
            await expect(win.locator('[data-role="cfg-section-pending"]')).toHaveCount(0);

            await pageHead(page).locator('[data-act="back"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'users', { timeout: 10_000 });
            await expect(configMenuRow.locator('[data-role="cfg-pending-pill"]')).toHaveCount(0);

            // 4. Cross-section safety validation, unsaved-leave confirmation & raw YAML sync.
            await configMenuRow.click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });

            // Disable whitelistMode in Security while listen is still off (allowed).
            await win.locator('[data-act="adm-cfg-section"][data-section="security"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            await win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="whitelistMode"]').click();
            await win.locator('[data-act="adm-cfg-save"]').click();
            await expect(windowToast(page)).toBeVisible();
            await pageHead(page).locator('[data-act="back"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });

            // Enable listen in Network while all auth flags are off, then disable IPv4 while IPv6 is off.
            await win.locator('[data-act="adm-cfg-section"][data-section="network"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            const listenToggle = win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="listen"]');
            await listenToggle.click();
            await expect(listenToggle).toHaveClass(/\bon\b/);
            const safetyBanners = win.locator('[data-role="cfg-safety-banner"]');
            await expect(safetyBanners).toHaveCount(1);
            await expect(safetyBanners.first()).toContainText('whitelistMode');
            await expect(win.locator('[data-act="adm-cfg-save"]')).toBeDisabled();

            await win.locator('[data-cfg-change="tribool"][data-cfg-key="protocol.ipv4"]').selectOption('false');
            await expect(safetyBanners).toHaveCount(2);
            await expect(safetyBanners.nth(1)).toContainText('protocol.ipv4');
            await expect(win.locator('[data-act="adm-cfg-save"]')).toBeDisabled();

            // Unsaved-leave confirm: Cancel keeps edits intact; Discard navigates back.
            await pageHead(page).locator('[data-act="back"]').click();
            await expect(windowConfirm(page)).toContainText('Discard unsaved changes?');
            await answerWindowConfirm(page, { confirm: false });
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection');
            await expect(listenToggle).toHaveClass(/\bon\b/);

            await pageHead(page).locator('[data-act="back"]').click();
            await answerWindowConfirm(page, { confirm: true });
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });

            // Raw YAML edit syncs updated value and pending-restart state back to Visual Config Center.
            await win.locator('[data-act="adm-cfg-raw"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigRaw', { timeout: 10_000 });
            const rawEditor = win.locator('[data-adm-code="config"]');
            const rawText = await readCodeEditorText(rawEditor);
            expect(rawText).toMatch(/skipContentCheck:\s*false/);

            await replaceCodeEditorText(page, rawEditor, rawText.replace(/skipContentCheck:\s*false/, 'skipContentCheck: true'));
            await win.locator('[data-act="adm-config-save"]').click();
            await expect(windowToast(page)).toBeVisible();

            await pageHead(page).locator('[data-act="back"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfig', { timeout: 10_000 });
            const hubPendingBanner = win.locator('[data-role="cfg-pending-restart-banner"]');
            await expect(hubPendingBanner).toBeVisible();
            await hubPendingBanner.locator('[data-act="adm-cfg-pending-toggle"]').click();
            await expect(hubPendingBanner.locator('[data-pending-key="skipContentCheck"]')).toContainText('false → true');
            await expect(hubPendingBanner.locator('[data-pending-key="whitelistMode"]')).toContainText('true → false');

            await win.locator('[data-act="adm-cfg-section"][data-section="imports"]').click();
            await expect(pageHead(page)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });
            await expect(win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="skipContentCheck"]')).toHaveClass(/\bon\b/);
            await expect(win.locator('[data-pending-note="skipContentCheck"]')).toContainText('Running: false → After restart: true');
        } finally {
            await server.stop();
        }
    });

    test('supports Chinese locale search terms in the config hub', async ({ page, resources }) => {
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'visual-config-center-zh-cn',
            extraConfig: { enableUserAccounts: false },
        });
        markOnboarded({ dataRoot: server.dataRoot });

        try {
            await page.addInitScript(() => {
                localStorage.setItem('language', 'zh-cn');
            });
            await awaitMainUI(page, server.baseURL);
            await page.waitForFunction(() => document.documentElement.lang === 'zh-cn', null, { timeout: 15_000 });

            await openAdminPage(page, 'adminConfig');
            const win = accountWindow(page);
            await win.locator('[data-adm-input="cfg-search"]').fill('白名单');
            await expect(win.locator('[data-act="adm-cfg-jump"][data-section="imports"][data-focus="whitelistImportDomains"]')).toBeVisible();
        } finally {
            await server.stop();
        }
    });

    test('redacts sensitive env overrides in DOM and network JSON and blocks non-admin with 403', async ({ browser, page, resources }) => {
        const envSecret = 'e2e-redacted-basic-auth-secret-9f3a';
        const server = await startServer({
            scope: resources,
            batchKey: 'server',
            scenarioId: 'visual-config-center-env-and-auth',
            extraConfig: { enableUserAccounts: true },
            extraEnv: { LUKER_BASICAUTHUSER_PASSWORD: envSecret },
        });

        try {
            const adminCtx = await browser.newContext();
            const adminPage = await adminCtx.newPage();
            try {
                await awaitMainUI(adminPage, server.baseURL);

                const structuredResPromise = adminPage.waitForResponse(
                    res => res.url().includes('/api/users/config/structured/get') && res.request().method() === 'POST',
                );
                await openAdminPage(adminPage, 'adminConfig');
                const structuredRes = await structuredResPromise;
                expect(structuredRes.status()).toBe(200);
                const structuredText = await structuredRes.text();
                expect(structuredText).not.toContain(envSecret);

                const structuredJson = JSON.parse(structuredText);
                expect(structuredJson.envOverrides['basicAuthUser.password']).toEqual({
                    envKey: 'LUKER_BASICAUTHUSER_PASSWORD',
                    redacted: true,
                });

                const win = accountWindow(adminPage);
                await win.locator('[data-act="adm-cfg-section"][data-section="security"]').click();
                await expect(pageHead(adminPage)).toHaveAttribute('data-view', 'adminConfigSection', { timeout: 10_000 });

                // Hidden child override warning attaches to its controlling parent (basicAuthMode).
                const hiddenEnvNote = win.locator('[data-hidden-note-for="basicAuthUser.password"] [data-env-key="basicAuthUser.password"]');
                await expect(hiddenEnvNote).toContainText('LUKER_BASICAUTHUSER_PASSWORD');
                await expect(hiddenEnvNote).toContainText('value hidden');
                expect(await adminPage.content()).not.toContain(envSecret);

                // Revealing basicAuthUser.password shows the redacted warning and keeps the env secret out of the input.
                await win.locator('[data-act="adm-cfg-toggle"][data-cfg-key="basicAuthMode"]').click();
                const visibleEnvNote = win.locator('[data-cfg-field="basicAuthUser.password"] [data-env-key="basicAuthUser.password"]');
                await expect(visibleEnvNote).toContainText('LUKER_BASICAUTHUSER_PASSWORD');
                await expect(visibleEnvNote).toContainText('value hidden');
                const pwInput = win.locator('[data-cfg-input="password"][data-cfg-key="basicAuthUser.password"]');
                await expect(pwInput).toHaveAttribute('type', 'password');
                await expect(pwInput).not.toHaveValue(envSecret);
                expect(await adminPage.content()).not.toContain(envSecret);

                await win.locator('[data-act="adm-cfg-reset"]').click();
                await createUserViaAdminUI(adminPage, { handle: 'alice', name: 'Alice', password: 'pw-alice' });
            } finally {
                await adminCtx.close();
            }

            await loginAs(page, server.baseURL, { handle: 'alice', password: 'pw-alice' });
            const statuses = await page.evaluate(async () => {
                const csrf = await fetch('/csrf-token').then(r => r.json()).then(d => d.token);
                const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
                const getRes = await fetch('/api/users/config/structured/get', { method: 'POST', headers, body: '{}' });
                const saveRes = await fetch('/api/users/config/structured/save', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ changes: { allowKeysExposure: true } }),
                });
                return { get: getRes.status, save: saveRes.status };
            });

            expect(statuses).toEqual({ get: 403, save: 403 });
        } finally {
            await server.stop();
        }
    });
});
