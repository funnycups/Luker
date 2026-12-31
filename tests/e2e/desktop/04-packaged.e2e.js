// The built artifact, driven the same way a user starts it: the app carries
// its own backend under its resources, so it is launched as a plain
// executable. Everything the shell would otherwise
// read from the checkout has to come out of the bundle instead.
//
// Run it through `npm run test:e2e:desktop:packaged`, which needs
// `desktop-app/dist` to be built first.

import { test, expect } from '../../harness/playwright.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchLukerDesktop } from '../_lib/desktop.js';
import { awaitMainUI } from '../_lib/page.js';

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

test('the packaged app renders the main UI on a local origin', async ({ resources }) => {
    const d = await launchLukerDesktop({ scope: resources, scenarioId: 'packaged-boot', packaged: true });
    expect(d.baseURL).toMatch(LOCAL_ORIGIN);
    expect(new URL(d.page.url()).origin).toBe(d.baseURL);
    await awaitMainUI(d.page, d.baseURL);
    await d.close();
});

test('the packaged backend tree stays read-only', async ({ resources }) => {
    const directory = await resources.directory('packaged backend read-only check');
    const userData = directory.path;
    const d = await launchLukerDesktop({ scope: resources, scenarioId: 'packaged-readonly', packaged: true, userData: directory });
    await awaitMainUI(d.page, d.baseURL);
    // The backend's writable state is redirected under userData, so the
    // resources tree it ships in is never written to.
    expect(existsSync(join(userData, 'backups'))).toBe(true);
    expect(existsSync(join(d.artifact.resourcesDir, 'luker', 'backups'))).toBe(false);
    await d.close();
});

test('a first run writes its config and data root under userData', async ({ resources }) => {
    const directory = await resources.directory('packaged first run');
    const userData = directory.path;
    const d = await launchLukerDesktop({ scope: resources, scenarioId: 'packaged-firstrun', packaged: true, userData: directory });
    expect(existsSync(join(userData, 'config.yaml'))).toBe(true);
    expect(existsSync(join(userData, 'data'))).toBe(true);
    await awaitMainUI(d.page, d.baseURL);
    await d.close();
});

test('the packaged app bundles and activates its embedded native-core addon', async ({ resources }) => {
    const d = await launchLukerDesktop({ scope: resources, scenarioId: 'packaged-native', packaged: true });
    try {
        await awaitMainUI(d.page, d.baseURL);
        const addonFile = join(d.artifact.resourcesDir, 'luker', 'native-core', 'build', 'luker_native.node');
        expect(existsSync(addonFile)).toBe(true);

        const versionResp = await fetch(`${d.baseURL}/version`);
        expect(versionResp.ok).toBe(true);

        const bindingUrl = pathToFileURL(join(d.artifact.resourcesDir, 'luker', 'src', 'native', 'binding.js')).href;
        const sqliteDriverUrl = pathToFileURL(join(d.artifact.resourcesDir, 'luker', 'src', 'storage', 'engines', 'sqlite-driver.js')).href;
        const probe = await d.electronApp.evaluate(async (_electron, urls) => {
            const vm = process.getBuiltinModule('node:vm');
            const dynamicImport = vm.runInThisContext(
                '(specifier) => import(specifier)',
                { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
            );
            const { EXPECTED_NATIVE_ABI_VERSION, getNativeBinding } = await dynamicImport(urls.bindingUrl);
            const { resolveSqliteDriver } = await dynamicImport(urls.sqliteDriverUrl);
            const binding = getNativeBinding();
            if (!binding) {
                return { loaded: false };
            }
            const { driver } = resolveSqliteDriver();
            return {
                loaded: true,
                abiVersion: binding.abiVersion,
                expectedAbi: EXPECTED_NATIVE_ABI_VERSION,
                ping: binding.ping(),
                capabilities: binding.capabilities,
                sqliteDriver: driver,
            };
        }, { bindingUrl, sqliteDriverUrl });

        expect(probe.loaded).toBe(true);
        expect(probe.abiVersion).toBe(probe.expectedAbi);
        expect(probe.ping).toBe('pong');
        expect(probe.sqliteDriver).toBe('native');
        for (const [cap, active] of Object.entries(probe.capabilities)) {
            expect({ cap, active }).toEqual({ cap, active: true });
        }
    } finally {
        await d.close();
    }
});
