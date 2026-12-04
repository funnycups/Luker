import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { writeEmbeddedCharacter } from '../character/_helpers.js';

const extensionFolder = 'JS-Slash-Runner';
const extensionName = `third-party/${extensionFolder}`;
const helperBasePath = `/scripts/extensions/${extensionName}`;
const helperScriptPath = `${helperBasePath}/index.js`;
const helperManifest = {
    display_name: 'Tavern Helper fixture',
    loading_order: 0,
    js: 'index.js',
};
const frontendSource = '<!DOCTYPE html><html><head><title>Panel</title></head><body>Panel</body></html>';
const greeting = [
    '```html', frontendSource, '```', '',
    '```javascript', 'const answer = 42;', '```',
].join('\n');

function installHelper(directory) {
    const extensionDirectory = join(directory, extensionFolder);
    mkdirSync(extensionDirectory, { recursive: true });
    writeFileSync(join(extensionDirectory, 'manifest.json'), JSON.stringify(helperManifest));
}

let server;
let globalExtensions;
let userExtensions;
let settingsFile;

test.describe.configure({ mode: 'default' });

test.beforeAll(async ({ workerResources }, testInfo) => {
    const scope = await workerResources.scenario(testInfo.file);
    const directory = await scope.directory('isolated global extensions');
    globalExtensions = directory.path;
    server = await startServer({
        scope,
        scenarioId: 'tavern-helper-startup-highlight',
        extraConfig: { globalExtensionsPath: globalExtensions, extensions: { autoUpdate: false } },
    });
    const user = join(server.dataRoot, 'default-user');
    userExtensions = join(user, 'extensions');
    settingsFile = join(user, 'settings.json');

    writeEmbeddedCharacter({
        dataRoot: server.dataRoot,
        overrides: { first_mes: greeting, alternate_greetings: [] },
    });
});

function configure({ install = 'local', disabled = false, optimize = true, renderEnabled = true } = {}) {
    for (const directory of [userExtensions, globalExtensions]) {
        rmSync(join(directory, extensionFolder, 'manifest.json'), { force: true });
    }
    if (install === 'local') installHelper(userExtensions);
    if (install === 'global') installHelper(globalExtensions);

    const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    settings.power_user.auto_load_chat = false;
    settings.extension_settings ??= {};
    settings.extension_settings.tavern_helper = { render: { enabled: renderEnabled, optimize_hljs: optimize } };
    settings.extension_settings.disabledExtensions = disabled ? [extensionName] : [];
    writeFileSync(settingsFile, JSON.stringify(settings));
}

test.beforeEach(async ({ page }) => {
    // Static assets can be served from an installed copy in the checkout.
    await page.route(url => url.pathname === `${helperBasePath}/manifest.json`, route => route.fulfill({ json: helperManifest }));
});

function loadHelperFixture(route) {
    return route.fulfill({
        contentType: 'text/javascript',
        body: 'document.documentElement.dataset.helperLoaded = "true";',
    });
}

async function openChat(page, baseURL) {
    await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
    await page.locator('#rightNavDrawerIcon').click();
    await page.locator('#rm_print_characters_block .character_select', { hasText: 'Ash the Cartographer' }).click();
    const code = page.locator('#chat .mes_text pre code');
    return {
        html: code.filter({ hasText: '<!DOCTYPE html>' }),
        javascript: code.filter({ hasText: 'const answer = 42;' }),
    };
}

for (const outcome of ['loads', 'fails']) {
    test(`first paint honors the saved setting when Tavern Helper ${outcome} later`, async ({ page }) => {
        configure({ install: outcome === 'loads' ? 'local' : 'global' });
        const metadata = await page.request.get(`${server.baseURL}/api/bootstrap/metadata`);
        expect((await metadata.json()).tavern_helper_extension).toBe(extensionName);

        const { promise: held, resolve: release } = Promise.withResolvers();
        await page.route(url => url.pathname === helperScriptPath, async (route) => {
            await held;
            if (outcome === 'loads') await loadHelperFixture(route);
            else await route.abort();
        });
        const helperRequestError = page.waitForRequest(request => new URL(request.url()).pathname === helperScriptPath, {
            timeout: 20_000,
        }).then(() => null, error => error);

        try {
            const { html, javascript } = await openChat(page, server.baseURL);
            await expect(html).toContainText(frontendSource);
            await expect(html.locator('.code-copy')).toHaveCount(1);
            await expect(html).not.toHaveAttribute('data-highlighted', 'yes');
            await expect(html.locator('span[class^="hljs-"]')).toHaveCount(0);
            await expect(javascript).toHaveAttribute('data-highlighted', 'yes');
            await expect(page.locator('html')).not.toHaveAttribute('data-helper-loaded', 'true');

            const requestError = await helperRequestError;
            if (requestError) {
                const diagnostics = await page.evaluate(async name => {
                    const { getStartupDiagnosticsSnapshot } = await import('/scripts/lib/startup-diagnostics.js');
                    const { currentStage, extensions } = getStartupDiagnosticsSnapshot();
                    return { currentStage, helper: extensions.items.find(item => item.name === name) };
                }, extensionName);
                throw new Error(`Tavern Helper did not reach its script request: ${JSON.stringify(diagnostics)}`, { cause: requestError });
            }
            release();
            const expected = outcome === 'loads'
                ? { loaded: 'true', highlighted: null }
                : { loaded: null, highlighted: 'yes' };
            await expect.poll(async () => ({
                loaded: await page.locator('html').getAttribute('data-helper-loaded'),
                highlighted: await html.getAttribute('data-highlighted'),
            }), { timeout: 15_000 }).toEqual(expected);
            await expect(html.locator('.code-copy')).toHaveCount(1);
        } finally {
            release();
        }
    });
}

for (const [label, options] of [
    ['Tavern Helper is absent', { install: 'none' }],
    ['Tavern Helper is disabled', { disabled: true }],
    ['frontend rendering is off', { renderEnabled: false }],
    ['the highlight setting is off', { optimize: false }],
]) {
    test(`ordinary highlighting stays enabled when ${label}`, async ({ page }) => {
        configure(options);
        await page.route(url => url.pathname === helperScriptPath, loadHelperFixture);
        const { html, javascript } = await openChat(page, server.baseURL);
        await expect(html).toHaveAttribute('data-highlighted', 'yes');
        await expect(javascript).toHaveAttribute('data-highlighted', 'yes');
    });
}
