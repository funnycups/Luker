import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { markOnboarded } from '../_lib/fixtures.js';
import {
    awaitMainUI,
    openUserSettingsDisclosure,
    selectCharacterByName,
    selectThemeOption,
} from '../_lib/page.js';
import { accountWindow, openAdminPage, windowToast } from '../_lib/account-window.js';
import { openOrchAddCustomToolPopup, openOrchestratorSkillManager, enableOrchestratorMode } from '../_lib/ui-orchestrator.js';
import { openMemoryWorkspace } from '../_lib/ui-mg-varops.js';
import { closeWorkbench, openCardAppStudio } from '../_lib/ui-workbench.js';
import {
    expectCodeEditorReadOnly,
    readCodeEditorText,
    replaceCodeEditorText,
    waitForCodeEditor,
} from '../_lib/code-editor.js';

let server;

const SEED_SKILL_MD = [
    '---',
    'name: harbor-watch',
    'description: Harbor lantern inspection checklist',
    '---',
    '',
    '# Harbor Watch',
    '',
    '```yaml',
    'signal: amber',
    '```',
    '',
].join('\n');

const SEED_NOTES_MD = '# Watch Notes\n\nTide turns at dawn.\n';

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    server = await startServer({
        scope,
        batchKey: 'code-editor',
        scenarioId: '146-code-editor-unification',
    });
    markOnboarded({ dataRoot: server.dataRoot });

    const skillDir = resolve(server.dataRoot, 'default-user', 'skills', 'global', 'harbor-watch');
    mkdirSync(resolve(skillDir, 'references'), { recursive: true });
    writeFileSync(resolve(skillDir, 'SKILL.md'), SEED_SKILL_MD);
    writeFileSync(resolve(skillDir, 'references', 'notes.md'), SEED_NOTES_MD);
});

async function openUserSettingsDrawer(page) {
    const drawer = page.locator('#user-settings-block');
    if (await drawer.evaluate(el => !el.classList.contains('openDrawer'))) {
        await page.locator('#user-settings-button .drawer-toggle').click();
        await expect(drawer).toHaveClass(/openDrawer/);
    }
}

async function closeUserSettingsDrawer(page) {
    const drawer = page.locator('#user-settings-block');
    if (await drawer.evaluate(el => el.classList.contains('openDrawer'))) {
        await page.locator('#user-settings-button .drawer-toggle').click();
        await expect(drawer).toHaveClass(/closedDrawer/);
    }
}

function makeToggleAbortRoute(isBlocked) {
    return async (route) => {
        if (isBlocked()) {
            await route.abort('failed');
            return;
        }
        await route.continue();
    };
}

const CODEMIRROR_BUNDLE_URL_RE = /\/(?:codemirror\.bundle\.js|_assets\/codemirror\.[^/]+\.js)(?:[?#]|$)/;

test.describe('#146 — unified CodeMirror 6 platform editor across Luker surfaces', () => {
    test('lazy-loads codemirror bundle only when an editor opens; config.yaml supports YAML highlight, Ctrl/Cmd+F, Escape precedence, theme sync, save, and reload undo isolation', async ({ page }) => {
        const cmRequests = [];
        page.on('request', (req) => {
            if (CODEMIRROR_BUNDLE_URL_RE.test(req.url())) {
                cmRequests.push(req.url());
            }
        });

        await awaitMainUI(page, server.baseURL);
        expect(cmRequests).toEqual([]);

        // Open Admin Runtime Config (config.yaml) via Visual Server Config Center → Raw YAML
        await openAdminPage(page, 'adminConfig');
        const win = accountWindow(page);
        await win.locator('[data-act="adm-cfg-raw"]').click();
        await expect(win.locator('.dw-pagehead')).toHaveAttribute('data-view', 'adminConfigRaw', { timeout: 10_000 });
        const editorRoot = win.locator('[data-adm-code="config"]');
        const cmContent = await waitForCodeEditor(editorRoot);
        expect(cmRequests.length).toBeGreaterThanOrEqual(1);

        // Verify YAML syntax highlighting spans are rendered inside .cm-content
        const initialYaml = await readCodeEditorText(editorRoot);
        expect(initialYaml).toContain('port:');
        await expect.poll(() => cmContent.locator('span[class]').count()).toBeGreaterThan(0);

        // Ctrl/Cmd+F opens CM6 search panel; first Escape closes search panel only; second Escape closes Account window
        await cmContent.click();
        await page.keyboard.press('ControlOrMeta+f');
        const searchPanel = editorRoot.locator('.cm-panel.cm-search');
        await expect(searchPanel).toBeVisible();
        const searchInput = searchPanel.locator('input[name="search"]');
        await searchInput.fill('port');
        await searchInput.press('Enter');

        await page.keyboard.press('Escape');
        await expect(searchPanel).toHaveCount(0);
        await expect(win).toBeVisible();

        // Switch LukerWindow color scheme between Mist (light) and Ocean (dark)
        const cmHost = editorRoot.locator('.luker-cm-host');
        await win.locator('[data-act="theme-menu"]').click();
        await win.locator('[data-act="theme"][data-theme="mist"]').click();
        await expect(cmHost).toHaveAttribute('data-cm-theme', 'light');
        await win.locator('[data-act="theme-menu"]').click();
        await win.locator('[data-act="theme"][data-theme="ocean"]').click();
        await expect(cmHost).toHaveAttribute('data-cm-theme', 'dark');

        // Edit & reload clears Undo history so Ctrl/Cmd+Z does not restore discarded text
        await replaceCodeEditorText(page, editorRoot, `${initialYaml}\n# unsaved-draft-marker`);
        await win.locator('[data-act="adm-config-reload"]').click();
        const confirmReload = win.locator('.dw-modal [data-r="1"]');
        await expect(confirmReload).toBeVisible();
        await confirmReload.click();
        await expect.poll(() => readCodeEditorText(editorRoot)).not.toContain('# unsaved-draft-marker');
        await cmContent.click();
        await page.keyboard.press('ControlOrMeta+z');
        expect(await readCodeEditorText(editorRoot)).not.toContain('# unsaved-draft-marker');

        // Ctrl/Cmd+S saves config.yaml to disk
        const savedYaml = `${initialYaml.trimEnd()}\n# cm-e2e-saved-comment\n`;
        await replaceCodeEditorText(page, editorRoot, savedYaml);
        await page.keyboard.press('ControlOrMeta+s');
        await expect(windowToast(page)).toBeVisible({ timeout: 10_000 });
        const configPath = resolve(server.dataRoot, '..', 'config.yaml');
        expect(readFileSync(configPath, 'utf8')).toContain('# cm-e2e-saved-comment');

        // Failed Reload followed by Retry syncs fresh server YAML into CodeMirror and clears Undo
        await replaceCodeEditorText(page, editorRoot, `${savedYaml}# stale-before-failed-reload\n`);
        const failRoute = async (route) => {
            await route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'simulated config reload failure' }),
            });
        };
        await page.route('**/api/users/config/get', failRoute, { times: 1 });
        try {
            await win.locator('[data-act="adm-config-reload"]').click();
            const confirmFailedReload = win.locator('.dw-modal [data-r="1"]');
            await expect(confirmFailedReload).toBeVisible();
            await confirmFailedReload.click();

            const retryBtn = win.locator('[data-act="adm-reload"][data-key="config"]');
            await expect(retryBtn).toBeVisible({ timeout: 10_000 });

            // Update config.yaml on disk before clicking Retry
            writeFileSync(configPath, `${savedYaml}# fresh-after-retry\n`);
            await retryBtn.click();

            await expect.poll(() => readCodeEditorText(editorRoot), { timeout: 10_000 }).toContain('# fresh-after-retry');
            expect(await readCodeEditorText(editorRoot)).not.toContain('# stale-before-failed-reload');

            const retriedContent = await waitForCodeEditor(editorRoot);
            await retriedContent.click();
            await page.keyboard.press('ControlOrMeta+z');
            expect(await readCodeEditorText(editorRoot)).toContain('# fresh-after-retry');
            expect(await readCodeEditorText(editorRoot)).not.toContain('# stale-before-failed-reload');
        } finally {
            await page.unroute('**/api/users/config/get', failRoute);
        }

        // Escape with no open search panel closes Account window
        await (await waitForCodeEditor(editorRoot)).click();
        await page.keyboard.press('Escape');
        await expect(win).toBeHidden();
    });

    test('admin announcement Markdown editor recovers from transient bundle failure, updates live preview, and clamps pastes to 10000 chars', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        // Block /codemirror.bundle.js until after adminNotice's first mount attempt
        // fails, then unblock and trigger a re-render via level toggle to verify retry.
        let blockBundle = true;
        const bundleRoute = makeToggleAbortRoute(() => blockBundle);
        await page.route(CODEMIRROR_BUNDLE_URL_RE, bundleRoute);
        try {
            await openAdminPage(page, 'adminNotices');
            const win = accountWindow(page);
            await win.locator('[data-act="adm-push"][data-view="adminNotice"]').click();
            await expect(win.locator('.dw-toast.error')).toBeVisible({ timeout: 10_000 });

            blockBundle = false;
            await win.locator('[data-act="adm-notice-level"][data-level="warning"]').click();
            const editorRoot = win.locator('[data-adm-code="notice-body"]');
            await waitForCodeEditor(editorRoot, { timeout: 15_000 });

            await replaceCodeEditorText(page, editorRoot, '## Maintenance\n\n**Harbor** beacon check');
            await expect(win.locator('[data-region="adm-preview"] strong')).toHaveText('Harbor');

            // Pasting > 10000 chars clamps cleanly to <= 10000 without breaking surrogate pairs
            const oversize = `${'a'.repeat(9999)}😀tail`;
            await replaceCodeEditorText(page, editorRoot, oversize);
            const clamped = await readCodeEditorText(editorRoot);
            expect(clamped.length).toBeLessThanOrEqual(10000);
            expect(clamped).toHaveLength(9999);
        } finally {
            await page.unroute(CODEMIRROR_BUNDLE_URL_RE, bundleRoute);
        }
    });

    test('theme #customCSS stays read-only on built-in Lens, supports Ctrl/Cmd+F after derive, and syncs with expand modal', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openUserSettingsDrawer(page);
        await openUserSettingsDisclosure(page, 'us_appearance_custom');

        const cssEditor = page.locator('#customCSS');
        await expectCodeEditorReadOnly(cssEditor, true);
        expect(await readCodeEditorText(cssEditor)).toBe('');
        await expect(page.locator('#customCSS_maximize')).toBeHidden();

        // Derive editable copy -> unlocks, focuses, populates CSS, shows maximize button
        await page.locator('#ui_preset_derive_button').click();
        await expectCodeEditorReadOnly(cssEditor, false);
        await expect(page.locator('#customCSS_maximize')).toBeVisible();

        const inlineContent = await waitForCodeEditor(cssEditor);
        await replaceCodeEditorText(page, cssEditor, '/* custom-rule */ #send_form { --cm-css-var: 17px; }');
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('send_form')).getPropertyValue('--cm-css-var').trim())).toBe('17px');

        // Ctrl/Cmd+F works directly inside inline #customCSS; Escape closes search bar without closing drawer
        await inlineContent.click();
        await page.keyboard.press('ControlOrMeta+f');
        await expect(cssEditor.locator('.cm-panel.cm-search input[name="search"]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(cssEditor.locator('.cm-panel.cm-search')).toHaveCount(0);
        await expect(page.locator('#user-settings-block')).toHaveClass(/openDrawer/);

        // Expand modal opens CodeMirror CSS editor and syncs bidirectionally with inline #customCSS
        await page.locator('#customCSS_maximize').click();
        const modalEditor = page.locator('dialog.popup[open] .luker_custom_css_modal_editor').last();
        await expect.poll(() => readCodeEditorText(modalEditor)).toContain('--cm-css-var: 17px;');
        await replaceCodeEditorText(page, modalEditor, '/* modal-rule */ #send_form { --cm-css-var: 29px; }');
        await expect.poll(() => readCodeEditorText(cssEditor)).toContain('--cm-css-var: 29px;');
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.getElementById('send_form')).getPropertyValue('--cm-css-var').trim())).toBe('29px');

        await page.locator('dialog.popup[open] .popup-button-ok').last().click();
        await expect(modalEditor).toHaveCount(0);

        // Switching to another editable user theme resets Undo history so Ctrl/Cmd+Z
        // cannot restore the previous theme's CSS over the newly selected theme.
        const themeB = {
            name: 'Harbor Slate',
            custom_css: '/* theme-b */ #send_form { --cm-css-var: 41px; }',
        };
        await page.locator('#ui_preset_import_file').setInputFiles({
            name: 'harbor-slate.json',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(themeB)),
        });
        await expect(page.locator('#themes option[value="Harbor Slate"]')).toHaveCount(1, { timeout: 10_000 });
        await selectThemeOption(page, 'Harbor Slate');
        await expect.poll(() => readCodeEditorText(cssEditor)).toContain('--cm-css-var: 41px;');
        await inlineContent.click();
        await page.keyboard.press('ControlOrMeta+z');
        expect(await readCodeEditorText(cssEditor)).toContain('--cm-css-var: 41px;');
        expect(await readCodeEditorText(cssEditor)).not.toContain('--cm-css-var: 29px;');

        await closeUserSettingsDrawer(page);
    });

    test('skill editor mounts CodeMirror with frontmatter, Ctrl/Cmd+S save, and isolated undo history across file switches', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await openOrchestratorSkillManager(page);

        const row = page.locator('.popup:visible .luker_skill_row[data-skill-name="harbor-watch"]');
        await expect(row).toBeVisible({ timeout: 15_000 });
        await row.locator('[data-skill-action="edit"]').click();

        const editor = page.locator('.popup:visible [data-editor-code]').last();
        await expect.poll(() => readCodeEditorText(editor), { timeout: 15_000 }).toBe(SEED_SKILL_MD);

        // Edit and save SKILL.md via Ctrl/Cmd+S
        const updatedSkill = `${SEED_SKILL_MD}Extra watch note.\n`;
        await replaceCodeEditorText(page, editor, updatedSkill);
        await page.keyboard.press('ControlOrMeta+s');
        await expect(page.locator('#toast-container .toast', { hasText: 'Saved SKILL.md' })).toBeVisible({ timeout: 15_000 });
        expect(readFileSync(resolve(server.dataRoot, 'default-user', 'skills', 'global', 'harbor-watch', 'SKILL.md'), 'utf8')).toBe(updatedSkill);

        // Switch to references/notes.md; Undo must NOT revert to SKILL.md content
        const notesRow = page.locator('.popup:visible .luker_skill_editor_file[data-file-path="references/notes.md"]').last();
        await notesRow.click();
        await expect.poll(() => readCodeEditorText(editor), { timeout: 10_000 }).toBe(SEED_NOTES_MD);
        const cmContent = await waitForCodeEditor(editor);
        await cmContent.click();
        await page.keyboard.press('ControlOrMeta+z');
        expect(await readCodeEditorText(editor)).toBe(SEED_NOTES_MD);
    });

    test('orchestrator custom tool editor mounts 3 CodeMirror editors, preserves Escape on search, validates, and saves', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await enableOrchestratorMode(page, 'loop', { closeAfter: false });

        const popup = await openOrchAddCustomToolPopup(page);
        const paramsEd = popup.locator('[data-orch-ct-parameters]');
        const bodyEd = popup.locator('[data-orch-ct-body]');
        const simEd = popup.locator('[data-orch-ct-simulatebody]');

        const bodyContent = await waitForCodeEditor(bodyEd);
        await waitForCodeEditor(paramsEd);
        await waitForCodeEditor(simEd);

        // Ctrl/Cmd+F + Escape closes search bar without closing popup
        await bodyContent.click();
        await page.keyboard.press('ControlOrMeta+f');
        await expect(bodyEd.locator('.cm-panel.cm-search')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(bodyEd.locator('.cm-panel.cm-search')).toHaveCount(0);
        await expect(popup).toBeVisible();

        // Fill valid tool and save
        await popup.locator('[data-orch-ct-name]').fill('check_tide');
        await popup.locator('[data-orch-ct-description]').fill('Inspect harbor tide height.');
        await replaceCodeEditorText(page, paramsEd, '{\n  "type": "object",\n  "properties": { "port": { "type": "string" } }\n}');
        await replaceCodeEditorText(page, bodyEd, 'return { level: "high", port: args.port || "north" };');
        await replaceCodeEditorText(page, simEd, 'return { simulated: true };');
        await popup.locator('.popup-button-ok').click();
        await popup.waitFor({ state: 'detached', timeout: 10_000 });
        await closeWorkbench(page);
    });

    test('memory graph raw JSON editor uses CodeMirror and Escape closes search panel before modal', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        const mg = await openMemoryWorkspace(page, { subview: 'settings' });

        await mg.getByRole('button', { name: /Edit graph JSON|编辑图 JSON|編輯圖 JSON/i }).click();
        const modal = mg.locator('.ml-schema-modal').last();
        const jsonEditor = modal.locator('[data-ml-settings-json]');
        const cmContent = await waitForCodeEditor(jsonEditor);
        expect(await readCodeEditorText(jsonEditor)).toContain('{');

        // Ctrl/Cmd+F + Escape closes search bar without closing the modal
        await cmContent.click();
        await page.keyboard.press('ControlOrMeta+f');
        await expect(jsonEditor.locator('.cm-panel.cm-search')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(jsonEditor.locator('.cm-panel.cm-search')).toHaveCount(0);
        await expect(modal).toBeVisible();

        // Second Escape closes the modal
        await cmContent.click();
        await page.keyboard.press('Escape');
        await expect(modal).toHaveCount(0);
        await closeWorkbench(page);
    });

    test('CardApp Studio uses shared CodeMirror without console errors', async ({ page }) => {
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, 'Seraphina');
        await openCardAppStudio(page);

        const studioCode = page.locator('[data-studio-code]');
        await waitForCodeEditor(studioCode, { timeout: 20_000 });

        const longCode = `${Array.from({ length: 60 }, (_, i) => `// harbor line ${i + 1}`).join('\n')}\nexport function init(ctx) {\n  return ctx;\n}\n`;
        await replaceCodeEditorText(page, studioCode, longCode);
        expect(await readCodeEditorText(studioCode)).toContain('export function init(ctx)');

        // Long files must stay bounded inside .card-app-studio-code and scroll inside .cm-scroller
        const layout = await studioCode.evaluate((container) => {
            const editor = container.querySelector('.cm-editor');
            const scroller = container.querySelector('.cm-scroller');
            return {
                containerHeight: container.clientHeight,
                editorHeight: editor ? editor.clientHeight : 0,
                scrollerClientHeight: scroller ? scroller.clientHeight : 0,
                scrollerScrollHeight: scroller ? scroller.scrollHeight : 0,
            };
        });
        expect(layout.containerHeight).toBeGreaterThan(100);
        expect(layout.editorHeight).toBeLessThanOrEqual(layout.containerHeight + 1);
        expect(layout.scrollerScrollHeight).toBeGreaterThan(layout.scrollerClientHeight);

        await page.locator('#card-app-studio-left [data-studio-action="close"]').click();
        await expect(page.locator('#card-app-studio-right')).toHaveCount(0);
        expect(errors).toEqual([]);
    });
});
