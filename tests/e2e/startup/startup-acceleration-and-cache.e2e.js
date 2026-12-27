import http from 'node:http';
import net from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { write as writePngCard } from '../../../src/character-card-parser.js';
import { markOnboarded, writePreset } from '../_lib/fixtures.js';
import { awaitMainUI, selectCharacterByName } from '../_lib/page.js';
import { ensureOaiDrawerOpen, selectPresetByName, setCounterInput } from '../preset/_helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const PROBE_EXT_NAME = 'live-binding-probe';
const HEAVY_PRESET_NAME = 'Heavy Blob Preset';
const HEAVY_CHAR_NAME = 'Harbor Cache Subject';
const HEAVY_CHAR_AVATAR = 'harbor-cache-subject.png';
const TARGET_UPDATED_TEMP = 0.67;

/**
 * Starts a transparent HTTP counting proxy in front of the real Luker server so
 * immutable browser-cache hits (0 TCP requests to `/_assets/*` and `/_v/*`)
 * and wire-level `304 Not Modified` responses can be observed directly at the
 * server boundary without altering production code.
 * @param {string} upstreamBaseUrl
 */
async function startCountingProxy(upstreamBaseUrl) {
    const upstream = new URL(upstreamBaseUrl);
    const records = [];
    const upgradeSockets = new Set();
    const proxyServer = http.createServer((clientReq, clientRes) => {
        const parsedUrl = new URL(clientReq.url || '/', upstreamBaseUrl);
        const headers = { ...clientReq.headers, host: upstream.host };
        const proxyReq = http.request({
            protocol: upstream.protocol,
            hostname: upstream.hostname,
            port: upstream.port,
            method: clientReq.method,
            path: clientReq.url,
            headers,
        }, (proxyRes) => {
            records.push({
                method: clientReq.method || 'GET',
                url: clientReq.url || '/',
                pathname: parsedUrl.pathname,
                searchParams: parsedUrl.searchParams,
                statusCode: proxyRes.statusCode || 0,
                ifNoneMatch: clientReq.headers['if-none-match'] || null,
                cacheControl: proxyRes.headers['cache-control'] || null,
                etag: proxyRes.headers.etag || null,
                timestamp: Date.now(),
            });
            clientRes.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
            proxyRes.pipe(clientRes);
        });
        proxyReq.on('error', (err) => {
            if (!clientRes.headersSent) {
                clientRes.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            }
            clientRes.end(`Proxy upstream error: ${err.message}`);
        });
        clientReq.pipe(proxyReq);
    });

    proxyServer.on('upgrade', (clientReq, clientSocket, head) => {
        upgradeSockets.add(clientSocket);
        clientSocket.on('close', () => upgradeSockets.delete(clientSocket));
        const upstreamSocket = net.connect(Number(upstream.port), upstream.hostname, () => {
            upgradeSockets.add(upstreamSocket);
            upstreamSocket.on('close', () => upgradeSockets.delete(upstreamSocket));
            const headerLines = [`${clientReq.method} ${clientReq.url} HTTP/${clientReq.httpVersion}`];
            for (let i = 0; i < clientReq.rawHeaders.length; i += 2) {
                const name = clientReq.rawHeaders[i];
                const value = clientReq.rawHeaders[i + 1];
                headerLines.push(`${name}: ${name.toLowerCase() === 'host' ? upstream.host : value}`);
            }
            upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
            if (head && head.length > 0) {
                upstreamSocket.write(head);
            }
            upstreamSocket.pipe(clientSocket);
            clientSocket.pipe(upstreamSocket);
        });
        upstreamSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstreamSocket.destroy());
    });

    await new Promise((resolveListen, rejectListen) => {
        proxyServer.once('error', rejectListen);
        proxyServer.listen(0, '127.0.0.1', resolveListen);
    });
    const addr = proxyServer.address();
    return {
        baseURL: `http://127.0.0.1:${addr.port}`,
        records,
        reset: () => {
            records.length = 0;
        },
        close: () => new Promise((resolveClose) => {
            for (const sock of upgradeSockets) {
                sock.destroy();
            }
            upgradeSockets.clear();
            proxyServer.closeAllConnections?.();
            proxyServer.close(() => resolveClose());
        }),
    };
}

function writeProbeExtension(dataRoot) {
    const extDir = join(dataRoot, 'default-user', 'extensions', PROBE_EXT_NAME);
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(extDir, 'manifest.json'), JSON.stringify({
        display_name: 'Live Binding Probe',
        loading_order: 999,
        requires: [],
        optional: [],
        js: 'index.js',
        version: '1.0.0',
        description: 'Verifies ESM facade live bindings and singleton identity.',
    }, null, 2));
    writeFileSync(join(extDir, 'index.js'), `
import { chat, this_chid, characters, main_api, eventSource, event_types } from '../../../../script.js';
import { getContext, extension_settings } from '../../../extensions.js';
import { world_names } from '../../../world-info.js';
import { getRegexScripts } from '../../../extensions/regex/engine.js';

globalThis.__lukerLiveBindingProbe = {
    getSnapshot() {
        const ctx = getContext();
        return {
            eventSourceSame: eventSource === ctx.eventSource,
            chatSame: chat === ctx.chat,
            extensionSettingsSame: extension_settings === ctx.extensionSettings,
            charactersLengthSame: Array.isArray(characters) && Array.isArray(ctx.characters) && characters.length === ctx.characters.length,
            hasEventTypes: Boolean(event_types && event_types.APP_READY && event_types.CHAT_CHANGED),
            hasRegexExport: typeof getRegexScripts === 'function',
            mainApi: main_api,
            thisChid: this_chid,
            chatLength: Array.isArray(chat) ? chat.length : -1,
            firstChatText: Array.isArray(chat) && chat[0] ? String(chat[0].mes ?? '') : '',
            charactersLength: Array.isArray(characters) ? characters.length : -1,
            selectedCharName: this_chid !== undefined && characters[this_chid] ? characters[this_chid].name : null,
            worldNamesIsArray: Array.isArray(world_names),
            worldNamesCount: Array.isArray(world_names) ? world_names.length : -1,
            regexScriptCount: Array.isArray(getRegexScripts()) ? getRegexScripts().length : -1,
        };
    },
};
`.trimStart());
    return extDir;
}

function writeHeavyCharacterCard(dataRoot) {
    const seed = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
    const charsDir = join(dataRoot, 'default-user', 'characters');
    mkdirSync(charsDir, { recursive: true });
    const cardPath = join(charsDir, HEAVY_CHAR_AVATAR);
    writeFileSync(cardPath, writePngCard(seed, JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: HEAVY_CHAR_NAME,
            description: 'Tracks grouped character ETag caching.',
            personality: 'Steady.',
            scenario: 'Archive room.',
            first_mes: 'Archive ledger open for inspection.',
            mes_example: '',
            tags: ['cache'],
            extensions: {
                talkativeness: 0.5,
                fav: false,
                cache_heavy_entries: Array.from({ length: 300 }, (_, i) => ({
                    index: i,
                    payload: `archive-entry-${i}-${'x'.repeat(120)}`,
                })),
            },
        },
    })));
    return cardPath;
}

function buildHeavyBlob() {
    // >2 MB deterministic JSON payload so isolated 304 validation clearly covers multi-MB blobs.
    return {
        version: 1,
        chunks: Array.from({ length: 220 }, (_, i) => ({
            id: `chunk-${i}`,
            text: `heavy-preset-blob-segment-${i}-${'a'.repeat(10_000)}`,
        })),
    };
}

function collectConsoleAndPageErrors(page) {
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => {
        pageErrors.push(err.message || String(err));
    });
    page.on('console', (msg) => {
        if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
        }
    });
    return { pageErrors, consoleErrors };
}

async function waitForReloadedMainUI(page) {
    const gate = page.locator('#userList .userSelect:last-child');
    try {
        await gate.waitFor({ state: 'visible', timeout: 2000 });
        await gate.click();
    } catch { /* auto-login path */ }
    await page.waitForFunction(() => document.getElementById('preloader') === null && !!window.Luker?.getContext
        && performance.getEntriesByName('[init] complete').length > 0, null, { timeout: 60_000 });
}

test.describe.configure({ mode: 'serial' });

test.describe('bundled startup acceleration, static immutable caching, and ETag isolation', () => {
    let server;
    let proxy;

    test.beforeAll(async ({ workerResources }, testInfo) => {
        const scope = await workerResources.scenario(testInfo.file);
        server = await startServer({
            scope,
            batchKey: 'startup',
            scenarioId: 'startup-acceleration-and-cache',
            extraConfig: {
                storage: { mode: 'fs' },
                performance: { bundleFrontend: true },
            },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        // Prevent pre-existing default SD WebUI localhost:7860 probes from emitting 500 console errors.
        const initialSettingsPath = join(server.dataRoot, 'default-user', 'settings.json');
        const initialSettings = JSON.parse(readFileSync(initialSettingsPath, 'utf8'));
        initialSettings.main_api = 'openai';
        initialSettings.extension_settings = initialSettings.extension_settings || {};
        initialSettings.extension_settings.sd = {
            ...(initialSettings.extension_settings.sd || {}),
            source: 'novel',
            auto_url: '',
        };
        writeFileSync(initialSettingsPath, JSON.stringify(initialSettings, null, 4));
        writeHeavyCharacterCard(server.dataRoot);
        proxy = await startCountingProxy(server.baseURL);
    });

    test.afterAll(async () => {
        await proxy?.close();
    });

    test('cold and warm bundled loads eliminate request storms and serve immutable assets with zero server hits', async ({ page }) => {
        const { pageErrors, consoleErrors } = collectConsoleAndPageErrors(page);
        proxy.reset();

        await awaitMainUI(page, proxy.baseURL);
        const coldRecords = [...proxy.records];

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);

        // Verify immutable bundle entrypoints and merged hashed stylesheets were served.
        expect(coldRecords.some(r => /^\/_assets\/app\.init\.[^/]+\.js$/.test(r.pathname))).toBe(true);
        expect(coldRecords.some(r => /^\/_assets\/app\.core\.[^/]+\.js$/.test(r.pathname))).toBe(true);
        expect(coldRecords.some(r => /^\/_assets\/app\.styles\.[^/]+\.css$/.test(r.pathname) && r.statusCode === 200)).toBe(true);
        expect(coldRecords.some(r => /^\/_assets\/app\.styles-post\.[^/]+\.css$/.test(r.pathname) && r.statusCode === 200)).toBe(true);
        expect(coldRecords.some(r => /^\/_v\/[^/]+\/css\/theme-overrides\.css$/.test(r.pathname) && r.statusCode === 200)).toBe(true);
        expect(coldRecords.some(r => /^\/_v\/[^/]+\/style\.css$/.test(r.pathname))).toBe(false);
        expect(coldRecords.some(r => /^\/_assets\/lazy\.ext\.workbench\.app\.[^/]+\.js$/.test(r.pathname))).toBe(false);
        expect(coldRecords.some(r => /^\/_assets\/lazy\.ext\.tts\.[^/]+\.js$/.test(r.pathname))).toBe(false);
        expect(coldRecords.some(r => /^\/_assets\/lazy\.ext\.stable-diffusion\.app\.[^/]+\.js$/.test(r.pathname))).toBe(false);

        // Verify coalesced startup discovery, catalog, and grouped settings requests.
        const discoverCalls = coldRecords.filter(r =>
            r.method === 'GET' && r.pathname === '/api/extensions/discover' && r.searchParams.get('includeManifests') === 'true');
        const catalogCalls = coldRecords.filter(r =>
            r.method === 'GET' && r.pathname === '/api/resources/catalog');
        const groupedFieldsCalls = coldRecords.filter(r =>
            r.method === 'GET' && r.pathname === '/api/settings/fields' && r.searchParams.get('mode') === 'grouped' && Boolean(r.searchParams.get('account')));
        const settingsGroupCalls = coldRecords.filter(r =>
            r.method === 'GET' && r.pathname === '/api/settings/group');

        expect(discoverCalls).toHaveLength(1);
        expect(catalogCalls).toHaveLength(1);
        expect(groupedFieldsCalls.length).toBeGreaterThanOrEqual(1);
        expect(settingsGroupCalls.length).toBeGreaterThanOrEqual(1);

        // Verify eliminated startup request storms.
        expect(coldRecords.filter(r => r.method === 'POST' && r.pathname === '/api/quick-replies/save')).toHaveLength(0);
        expect(coldRecords.filter(r => r.method === 'POST' && r.pathname === '/api/worldinfo/list')).toHaveLength(0);
        expect(coldRecords.filter(r => r.method === 'POST' && r.pathname === '/api/avatars/get')).toHaveLength(0);

        // Wait for any first-boot settings writes (e.g. accountStorage / default seeding) to settle,
        // then run one priming reload so the warm reload measures steady-state 304 revalidation.
        const waitForSettingsQuiet = async (quietMs = 1800, maxWaitMs = 8000) => {
            const start = Date.now();
            while (Date.now() - start < maxWaitMs) {
                const writes = proxy.records.filter(r => r.method === 'POST' && r.pathname.startsWith('/api/settings/'));
                const lastWriteAt = writes.length > 0 ? writes[writes.length - 1].timestamp : start;
                if (Date.now() - lastWriteAt >= quietMs) {
                    return writes;
                }
                await page.waitForTimeout(200);
            }
            return proxy.records.filter(r => r.method === 'POST' && r.pathname.startsWith('/api/settings/'));
        };
        // Wait for first-boot settings initialization (e.g. accountStorage migration, default persona
        // registration, and last global avatar persistence) to reach steady state before measuring warm 304s.
        for (let round = 0; round < 3; round++) {
            const writes = await waitForSettingsQuiet();
            if (writes.length === 0) {
                break;
            }
            proxy.reset();
            await page.reload();
            await waitForReloadedMainUI(page);
        }

        // Warm reload: immutable assets must come purely from browser memory/disk cache (0 server hits).
        proxy.reset();
        await page.reload();
        await waitForReloadedMainUI(page);
        const warmRecords = [...proxy.records];

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);

        const warmImmutableHits = warmRecords.filter(r => r.pathname.startsWith('/_assets/') || r.pathname.startsWith('/_v/'));
        expect(warmImmutableHits).toEqual([]);

        const warmFields = warmRecords.filter(r => r.method === 'GET' && r.pathname === '/api/settings/fields');
        const warmGroups = warmRecords.filter(r => r.method === 'GET' && r.pathname === '/api/settings/group');
        const warmCatalog = warmRecords.filter(r => r.method === 'GET' && r.pathname === '/api/resources/catalog');

        expect(warmFields.length).toBeGreaterThanOrEqual(1);
        expect(warmGroups.length).toBeGreaterThanOrEqual(1);
        expect(warmCatalog.length).toBeGreaterThanOrEqual(1);
        expect(warmFields.every(r => r.statusCode === 304)).toBe(true);
        expect(warmGroups.every(r => r.statusCode === 304)).toBe(true);
        expect(warmCatalog.every(r => r.statusCode === 304)).toBe(true);
    });

    test('third-party extension receives live ESM facade bindings and singleton identity', async ({ page }) => {
        const extDir = writeProbeExtension(server.dataRoot);
        try {
            const { pageErrors, consoleErrors } = collectConsoleAndPageErrors(page);
            await awaitMainUI(page, proxy.baseURL);

            await page.waitForFunction(() => Boolean(globalThis.__lukerLiveBindingProbe), null, { timeout: 20_000 });
            const initial = await page.evaluate(() => globalThis.__lukerLiveBindingProbe.getSnapshot());

            expect(pageErrors).toEqual([]);
            expect(consoleErrors).toEqual([]);
            expect(initial.eventSourceSame).toBe(true);
            expect(initial.chatSame).toBe(true);
            expect(initial.extensionSettingsSame).toBe(true);
            expect(initial.charactersLengthSame).toBe(true);
            expect(initial.hasEventTypes).toBe(true);
            expect(initial.hasRegexExport).toBe(true);
            expect(initial.worldNamesIsArray).toBe(true);
            expect(initial.charactersLength).toBeGreaterThanOrEqual(1);

            // Select a character and open its chat through the real UI.
            await selectCharacterByName(page, HEAVY_CHAR_NAME);
            await page.waitForFunction(() => {
                const snap = globalThis.__lukerLiveBindingProbe?.getSnapshot?.();
                return snap && snap.selectedCharName === 'Harbor Cache Subject' && snap.chatLength > 0;
            }, null, { timeout: 20_000 });

            const afterSelect = await page.evaluate(() => globalThis.__lukerLiveBindingProbe.getSnapshot());
            expect(afterSelect.thisChid).not.toBe(initial.thisChid);
            expect(afterSelect.selectedCharName).toBe(HEAVY_CHAR_NAME);
            expect(afterSelect.chatLength).toBeGreaterThan(0);
            expect(afterSelect.firstChatText).toContain('Archive ledger open for inspection.');

            // Send a real message via composer and verify live chat array mutation is observed through the static import.
            const sentMarker = 'Live binding message marker.';
            const sendInput = page.locator('#send_textarea');
            await sendInput.click();
            await sendInput.fill(`/sendas name="Visitor" ${sentMarker}`);
            await sendInput.press('Enter');
            await page.waitForFunction(
                (expectedLen) => globalThis.__lukerLiveBindingProbe.getSnapshot().chatLength > expectedLen,
                afterSelect.chatLength,
                { timeout: 15_000 },
            );
            const afterSend = await page.evaluate(() => globalThis.__lukerLiveBindingProbe.getSnapshot());
            expect(afterSend.chatLength).toBe(afterSelect.chatLength + 1);
            expect(afterSend.eventSourceSame).toBe(true);
        } finally {
            rmSync(extDir, { recursive: true, force: true });
        }
    });

    test('bundled built-in extensions report canonical pluginIds via getListenersMeta', async ({ page }) => {
        const { pageErrors } = collectConsoleAndPageErrors(page);
        await awaitMainUI(page, proxy.baseURL);

        const pluginReport = await page.evaluate(() => {
            const ctx = window.SillyTavern.getContext();
            const eventNames = [
                ctx.eventTypes.APP_READY,
                ctx.eventTypes.CHAT_CHANGED,
                ctx.eventTypes.USER_MESSAGE_RENDERED,
                ctx.eventTypes.CHARACTER_MESSAGE_RENDERED,
                ctx.eventTypes.MESSAGE_RECEIVED,
                ctx.eventTypes.GENERATION_BEFORE_API_REQUEST,
            ].filter(Boolean);

            const byEvent = {};
            const allPluginIds = new Set();
            for (const eventName of eventNames) {
                const meta = ctx.eventSource.getListenersMeta(eventName);
                const ids = [...new Set(meta.map(m => String(m?.pluginId || '').trim()).filter(Boolean))];
                byEvent[eventName] = ids;
                for (const id of ids) {
                    allPluginIds.add(id);
                }
            }
            return {
                byEvent,
                allPluginIds: [...allPluginIds].sort(),
            };
        });

        expect(pageErrors).toEqual([]);
        expect(pluginReport.allPluginIds).toEqual(expect.arrayContaining([
            'memory-graph',
            'orchestrator',
            'regex',
            'quick-reply',
        ]));
        expect(pluginReport.allPluginIds).not.toContain('shared');
    });

    test('isolates multi-MB preset and oai_settings extension blobs with 304 after temperature edit, and reuses character group cache on unshallow', async ({ page }) => {
        const heavyBlob = buildHeavyBlob();
        const serializedSize = JSON.stringify(heavyBlob).length;
        expect(serializedSize).toBeGreaterThan(2 * 1024 * 1024);

        writePreset({
            dataRoot: server.dataRoot,
            name: HEAVY_PRESET_NAME,
            overrides: {
                temperature: 0.42,
                openai_max_context: 4096,
                openai_max_tokens: 300,
                extensions: {
                    test_heavy_blob: heavyBlob,
                },
            },
        });

        // Seed active OpenAI preset and mirror heavy extension into oai_settings.extensions so both
        // `/api/presets/extension` and `/api/settings/field` serve the multi-MB blob independently.
        const settingsPath = join(server.dataRoot, 'default-user', 'settings.json');
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        settings.main_api = 'openai';
        settings.oai_settings = {
            ...(settings.oai_settings || {}),
            preset_settings_openai: HEAVY_PRESET_NAME,
            global_preset_settings_openai: HEAVY_PRESET_NAME,
            temp_openai: 0.42,
            extensions: {
                ...(settings.oai_settings?.extensions || {}),
                test_heavy_blob: heavyBlob,
            },
        };
        writeFileSync(settingsPath, JSON.stringify(settings, null, 4));

        const { pageErrors, consoleErrors } = collectConsoleAndPageErrors(page);

        // Initial load populates HTTP cache for the preset extension, settings extension field, and character group.
        proxy.reset();
        await awaitMainUI(page, proxy.baseURL);

        const initialPresetExt = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/presets/extension' && r.searchParams.get('key') === 'test_heavy_blob');
        const initialSettingsExt = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/settings/field' && r.searchParams.get('path') === '/oai_settings/extensions/test_heavy_blob');
        expect(initialPresetExt.length).toBeGreaterThanOrEqual(1);
        expect(initialSettingsExt.length).toBeGreaterThanOrEqual(1);
        expect(initialPresetExt.some(r => r.statusCode === 200)).toBe(true);
        expect(initialSettingsExt.some(r => r.statusCode === 200)).toBe(true);

        // Unshallow the heavy character card once to populate `/api/characters/group` cache.
        await selectCharacterByName(page, HEAVY_CHAR_NAME);
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Boolean(ctx.characters[ctx.characterId]?.json_data);
        }, null, { timeout: 20_000 });
        const initialCharGroups = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/characters/group');
        expect(initialCharGroups.length).toBeGreaterThanOrEqual(1);
        expect(initialCharGroups.some(r => r.statusCode === 200)).toBe(true);

        // Advance chat state (`date_last_chat`) without modifying the card PNG.
        const chatSave = page.waitForResponse(response => {
            const p = new URL(response.url()).pathname;
            return (p === '/api/chats/append' || p === '/api/chats/save' || p === '/api/chats/patch')
                && response.request().method() === 'POST';
        });
        const sendInput = page.locator('#send_textarea');
        await sendInput.click();
        await sendInput.fill('/sendas name="Visitor" Checking group cache stability.');
        await sendInput.press('Enter');
        expect((await chatSave).ok()).toBe(true);

        // Mutate preset core temperature through real UI and save both preset and settings.
        await ensureOaiDrawerOpen(page);
        await selectPresetByName(page, HEAVY_PRESET_NAME);
        const settingsPatchPromise = page.waitForResponse(response => {
            const p = new URL(response.url()).pathname;
            return (p === '/api/settings/patch' || p === '/api/settings/save') && response.request().method() === 'POST';
        });
        await setCounterInput(page, '#temp_counter_openai', TARGET_UPDATED_TEMP);
        await settingsPatchPromise;
        const presetSavePromise = page.waitForResponse(response =>
            new URL(response.url()).pathname === '/api/presets/save' && response.request().method() === 'POST');
        await page.locator('#update_oai_preset').click();
        expect((await presetSavePromise).ok()).toBe(true);

        // Reload and verify both multi-MB blobs revalidate with 304 while updated temperature renders in UI.
        const preReloadProbe404Count = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/worldinfo/get' && r.searchParams.get('name') === '__SEARCH_TOOLS__' && r.statusCode === 404).length;
        const preReloadUnexpectedErrors = proxy.records.filter(r =>
            r.statusCode >= 400
            && !(r.method === 'GET' && r.pathname === '/api/worldinfo/get' && r.searchParams.get('name') === '__SEARCH_TOOLS__' && r.statusCode === 404));
        expect(preReloadUnexpectedErrors).toEqual([]);

        proxy.reset();
        await page.reload();
        await waitForReloadedMainUI(page);
        await ensureOaiDrawerOpen(page);
        await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(TARGET_UPDATED_TEMP, 5);

        const reloadPresetExt = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/presets/extension' && r.searchParams.get('key') === 'test_heavy_blob');
        const reloadSettingsExt = proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/settings/field' && r.searchParams.get('path') === '/oai_settings/extensions/test_heavy_blob');

        expect(reloadPresetExt.length).toBeGreaterThanOrEqual(1);
        expect(reloadSettingsExt.length).toBeGreaterThanOrEqual(1);
        expect(reloadPresetExt.every(r => r.statusCode === 304)).toBe(true);
        expect(reloadSettingsExt.every(r => r.statusCode === 304)).toBe(true);

        // Re-select/unshallow the character card and verify `/api/characters/group` revalidates with 304.
        const beforeUnshallowCount = proxy.records.length;
        await selectCharacterByName(page, HEAVY_CHAR_NAME);
        await page.waitForFunction(() => {
            const ctx = window.Luker.getContext();
            return Boolean(ctx.characters[ctx.characterId]?.json_data);
        }, null, { timeout: 20_000 });
        const unshallowCharGroups = proxy.records.slice(beforeUnshallowCount).filter(r =>
            r.method === 'GET' && r.pathname === '/api/characters/group');
        expect(unshallowCharGroups.length).toBeGreaterThanOrEqual(1);
        expect(unshallowCharGroups.every(r => r.statusCode === 304)).toBe(true);

        const unexpectedHttpErrors = proxy.records.filter(r =>
            r.statusCode >= 400
            && !(r.method === 'GET' && r.pathname === '/api/worldinfo/get' && r.searchParams.get('name') === '__SEARCH_TOOLS__' && r.statusCode === 404));
        const expectedProbe404Count = preReloadProbe404Count + proxy.records.filter(r =>
            r.method === 'GET' && r.pathname === '/api/worldinfo/get' && r.searchParams.get('name') === '__SEARCH_TOOLS__' && r.statusCode === 404).length;

        expect(unexpectedHttpErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toHaveLength(expectedProbe404Count);
        expect(consoleErrors.every(msg => msg === 'Failed to load resource: the server responded with a status of 404 (Not Found)')).toBe(true);
    });
});
