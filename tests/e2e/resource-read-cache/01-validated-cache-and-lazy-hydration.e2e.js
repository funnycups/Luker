// Validated resource read cache & lazy hydration across accounts, characters, documents, settings, CardApp presets, and state.

import { test, expect } from '../../harness/playwright.js';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { startServer } from '../../harness/server.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import {
    approveCardAppTrustPopup,
    awaitMainUI,
    lukerSelectTrigger,
    openExtensionsDrawer,
    openInlineDrawer,
    openUserSettingsDrawer,
    reloadAndAwait,
    selectCharacterByName,
    selectLukerOption,
} from '../_lib/page.js';
import { loginAs } from '../_lib/sync.js';
import { editSelectedCharacterFields, importCharacterFile, openCharacterList } from '../_lib/ui-character.js';
import { importWorldDocument, selectWorldBook } from '../_lib/ui-worldinfo.js';
import { ensureOaiDrawerOpen } from '../preset/_helpers.js';
import { write as writePngCard, read as readPngCard } from '../../../src/character-card-parser.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

// ---------------------------------------------------------------------------
// 1. Account bootstrap metadata & multi-user logout/login identity
// ---------------------------------------------------------------------------
test('resource metadata keeps account identity across reload and a new login', async ({ page, resources }) => {
    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'resource-cache-account',
        extraConfig: { enableUserAccounts: true },
    });

    const metadata = () => page.waitForResponse(response => new URL(response.url()).pathname === '/api/bootstrap/metadata');
    const initial = metadata();
    await loginAs(page, server.baseURL, { handle: 'default-user', password: '' });
    expect((await initial).status()).toBe(200);
    expect((await (await initial).json()).account).toBe('default-user');
    const reloaded = metadata();
    await awaitMainUI(page, server.baseURL);
    expect((await reloaded).status()).toBe(200);
    expect((await (await reloaded).json()).account).toBe('default-user');

    await openUserSettingsDrawer(page);
    await page.locator('#logout_button').click();
    await page.waitForURL(/\/login/);

    const afterLogout = await page.request.get(`${server.baseURL}/api/bootstrap/metadata`, {
        maxRedirects: 0,
    });
    expect(afterLogout.status()).toBe(403);

    const renewed = metadata();
    await loginAs(page, server.baseURL, { handle: 'default-user', password: '' });
    expect((await renewed).status()).toBe(200);
    expect((await (await renewed).json()).account).toBe('default-user');
});

// ---------------------------------------------------------------------------
// 2. CardApp preset list & read through real context
// ---------------------------------------------------------------------------
test('CardApp buttons list and read persisted preset documents through the real context', async ({ page, resources }) => {
    const characterName = 'The Harbor Archivist';
    const presetName = 'Harbor Ledger';
    const presetBody = {
        temperature: 0.37,
        top_p: 0.81,
        extensions: {
            harbor_ledger: { columns: ['departure', 'destination'], archived: true },
        },
    };
    const cardAppEntry = `
export function init(ctx) {
    for (const [id, label, action] of [
        ['save', 'Save ledger preset', async () => {
            const saved = await ctx.lukerContext.presets.save(
                { collection: 'openai', name: ${JSON.stringify(presetName)}, origin: { kind: 'global' } },
                ${JSON.stringify(presetBody)},
                { select: false },
            );
            return { ok: saved.ok, name: saved.ref?.name };
        }],
        ['list', 'List ledger presets', () => ctx.listPresetDocuments('openai')],
        ['read', 'Read ledger preset', () => ctx.readPresetDocument('openai', ${JSON.stringify(presetName)})],
    ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        const output = document.createElement('pre');
        output.id = 'ledger-preset-' + id;
        button.addEventListener('click', async () => {
            output.textContent = '';
            try {
                output.textContent = JSON.stringify(await action());
            } catch (error) {
                output.textContent = JSON.stringify({ error: error.message });
            }
        });
        ctx.container.append(button, output);
    }
}
`;

    const directory = (await resources.directory('cardapp-presets')).path;
    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'cardapp-presets',
    });
    const cardPath = join(directory, 'harbor-archivist.png');
    writeFileSync(cardPath, writePngCard(
        readFileSync(join(REPO_ROOT, 'default/content/default_Seraphina.png')),
        JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: characterName,
                description: 'Keeps the harbor records in a weathered ledger.',
                first_mes: 'The departures are ready to be recorded.',
                tags: [],
                extensions: {
                    card_app: { enabled: true, entry: 'index.js', files: { 'index.js': cardAppEntry } },
                },
            },
        }),
    ));

    const openArchivist = async ({ approveTrust = false } = {}) => {
        await openCharacterList(page);
        await page.locator('#rm_print_characters_block .character_select', { hasText: characterName }).click();
        if (approveTrust) {
            await approveCardAppTrustPopup(page);
        }
        const drawer = page.locator('#rightNavDrawerIcon');
        if (await drawer.evaluate(element => element.classList.contains('openIcon'))) {
            await drawer.click();
        }
        await expect(page.getByRole('button', { name: 'Save ledger preset', exact: true })).toBeVisible();
    };

    await awaitMainUI(page, server.baseURL);
    await openCharacterList(page);
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#character_import_button').click();
    await (await chooser).setFiles(cardPath);
    await expect(page.locator('#rm_print_characters_block .character_select', { hasText: characterName })).toBeVisible();
    await openArchivist({ approveTrust: true });

    await page.getByRole('button', { name: 'Save ledger preset', exact: true }).click();
    await expect(page.locator('#ledger-preset-save')).toHaveText(JSON.stringify({ ok: true, name: presetName }));
    const persisted = JSON.parse(readFileSync(
        join(server.dataRoot, 'default-user', 'OpenAI Settings', `${presetName}.json`), 'utf8'));
    expect(persisted).toEqual(presetBody);

    await awaitMainUI(page, server.baseURL);
    await openArchivist();
    const requests = [];
    page.on('request', request => requests.push({ method: request.method(), url: new URL(request.url()) }));

    await page.getByRole('button', { name: 'List ledger presets', exact: true }).click();
    await page.getByRole('button', { name: 'Read ledger preset', exact: true }).click();
    const listing = page.locator('#ledger-preset-list');
    const documentEl = page.locator('#ledger-preset-read');
    await expect(listing).not.toBeEmpty();
    await expect(documentEl).not.toBeEmpty();
    expect({ list: JSON.parse(await listing.textContent()), read: JSON.parse(await documentEl.textContent()) }).toEqual({
        list: expect.arrayContaining([presetName]),
        read: presetBody,
    });
    for (const endpoint of ['/api/presets/list', '/api/presets/envelope', '/api/presets/extension']) {
        expect(requests.some(request => request.method === 'GET'
            && request.url.pathname === endpoint && request.url.searchParams.get('apiId') === 'openai')).toBe(true);
    }
});

// ---------------------------------------------------------------------------
// 3. Character field caching, 304 revalidation, and V2 normalization
// ---------------------------------------------------------------------------
test.describe.serial('character field cache and V2 normalization', () => {
    const NAME = 'Resource Reader';
    const SENTINEL = 'cache-sensitive-extension-value';

    let scope;
    let server;
    let mock;
    let pngPath;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'resource-cache-characters' });
        mock = await startMockLLM({ scriptedReplies: ['Acknowledged.'] });
        server = await startServer({
            scope,
            batchKey: 'server',
            scenarioId: 'resource-character',
            extraConfig: { storage: { mode: 'fs' } },
        });
        markOnboarded({ dataRoot: server.dataRoot });
        bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

        const tmpDir = (await scope.directory('resource-character')).path;
        const seed = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
        const payload = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            unknown_root: { keep: true },
            data: {
                name: NAME,
                description: 'A visitor from the cache ledger.',
                personality: 'Patient.',
                scenario: 'A quiet room.',
                first_mes: 'The ledger is open.',
                mes_example: '',
                tags: [],
                extensions: {
                    cache_fixture: {
                        enabled: true,
                        history: Array.from({ length: 400 }, (_, index) => ({ index, text: `${SENTINEL}-${index}` })),
                    },
                },
                character_book: {
                    name: 'resource-book',
                    entries: [{ keys: ['ledger'], content: 'Embedded text.', enabled: true }],
                },
            },
        };
        pngPath = join(tmpDir, 'resource-reader.png');
        writeFileSync(pngPath, writePngCard(seed, JSON.stringify(payload)));
    });

    test.afterAll(async () => {
        await mock?.stop();
        await scope?.dispose();
    });

    test('loads a complete character from source fields and runtime meta', async ({ page }) => {
        await awaitMainUI(page, server.baseURL);

        const requests = [];
        page.on('request', request => requests.push(new URL(request.url())));

        await importCharacterFile(page, { filePath: pngPath, expectedName: NAME });

        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Network.enable');
        const cdpRequestHeaders = new Map();
        const cdpWireStatusByRequestId = new Map();
        const cdpResponses = [];
        cdp.on('Network.requestWillBeSentExtraInfo', event => {
            cdpRequestHeaders.set(event.requestId, event.headers || {});
        });
        cdp.on('Network.responseReceivedExtraInfo', event => {
            cdpWireStatusByRequestId.set(event.requestId, event.statusCode);
        });
        cdp.on('Network.responseReceived', event => {
            cdpResponses.push({
                requestId: event.requestId,
                pathname: new URL(event.response.url).pathname,
                status: event.response.status,
                fromDiskCache: event.response.fromDiskCache,
            });
        });

        const selecting = selectCharacterByName(page, NAME);
        const lorePrompt = page.getByRole('dialog').filter({ hasText: 'This character has an embedded World/Lorebook.' });
        await lorePrompt.getByRole('button', { name: 'No', exact: true }).click();
        await selecting;
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return Boolean(context.characters[context.characterId]?.json_data);
        }, { timeout: 20_000 });

        const read = await page.evaluate(() => {
            const context = window.Luker.getContext();
            const character = context.characters[context.characterId];
            return {
                jsonData: character.json_data,
                description: character.data?.description,
                extension: character.data?.extensions?.cache_fixture,
                rootUnknown: character.unknown_root,
            };
        });
        expect(read.description).toBe('A visitor from the cache ledger.');
        expect(read.extension.enabled).toBe(true);
        expect(read.extension.history).toHaveLength(400);
        expect(read.extension.history[399].text).toBe(`${SENTINEL}-399`);
        expect(read.rootUnknown).toEqual({ keep: true });

        const avatar = await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].avatar;
        });
        expect(readdirSync(join(server.dataRoot, 'default-user', 'characters'))).toContain(avatar);
        expect(avatar).toBeTruthy();
        expect(read.jsonData).toBe(readPngCard(readFileSync(join(server.dataRoot, 'default-user', 'characters', avatar))));

        expect(requests.some(url => url.pathname === '/api/characters/fields')).toBe(true);
        expect(requests.some(url => url.pathname === '/api/characters/field')).toBe(true);
        expect(requests.some(url => url.pathname === '/api/characters/meta')).toBe(true);
        expect(requests.some(url => url.pathname === '/api/characters/get')).toBe(false);

        await page.waitForFunction(() => window.Luker.getContext().chat.length > 0);
        const patchResponse = page.waitForResponse(response =>
            response.url().includes('/api/characters/patch') && response.request().method() === 'POST');
        await editSelectedCharacterFields(page, { description: 'Edited through the cached field path.' });
        const patched = await patchResponse;
        expect(patched.status()).toBe(200);
        const patchBody = JSON.parse(patched.request().postData() || '{}');
        expect(patchBody.operations).toEqual([
            { op: 'add', path: '/data/description', value: 'Edited through the cached field path.' },
        ]);
        await page.waitForFunction(() => window.Luker.getContext().characters[window.Luker.getContext().characterId]?.data?.description === 'Edited through the cached field path.');
        expect(await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].data.extensions.cache_fixture.history.length;
        })).toBe(400);

        await page.reload();
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, NAME);
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return Boolean(context.characters[context.characterId]?.json_data);
        }, { timeout: 20_000 });
        expect(await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].data.extensions.cache_fixture.history[0].text;
        })).toBe(`${SENTINEL}-0`);

        for (const description of ['Round trip A', 'Round trip B', 'Round trip A']) {
            await editSelectedCharacterFields(page, { description });
            await expect(page.locator('#description_textarea')).toHaveValue(description);
        }

        await page.reload();
        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, NAME);
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return Boolean(context.characters[context.characterId]?.json_data);
        }, { timeout: 20_000 });
        expect(await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].data.description;
        })).toBe('Round trip A');

        const previousDateLastChat = await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].date_last_chat;
        });
        const chatWriteResponse = page.waitForResponse(response => {
            const pathname = new URL(response.url()).pathname;
            return (pathname === '/api/chats/append' || pathname === '/api/chats/save' || pathname === '/api/chats/patch')
                && response.request().method() === 'POST';
        });
        await page.locator('#send_textarea').fill('/sendas name="Visitor" Checking cache stability after chat save.');
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#send_but').click();
        expect((await chatWriteResponse).ok()).toBe(true);

        const responseMarker = cdpResponses.length;
        await reloadAndAwait(page, server.baseURL);
        await selectCharacterByName(page, NAME);
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return Boolean(context.characters[context.characterId]?.json_data);
        }, { timeout: 20_000 });

        const reloadResponses = cdpResponses.slice(responseMarker).map(entry => ({
            ...entry,
            wireStatus: cdpWireStatusByRequestId.get(entry.requestId) ?? entry.status,
            ifNoneMatch: cdpRequestHeaders.get(entry.requestId)?.['If-None-Match']
                || cdpRequestHeaders.get(entry.requestId)?.['if-none-match']
                || null,
        }));
        const fieldsEntries = reloadResponses.filter(entry => entry.pathname === '/api/characters/fields');
        const fieldEntries = reloadResponses.filter(entry => entry.pathname === '/api/characters/field');
        const metaEntries = reloadResponses.filter(entry => entry.pathname === '/api/characters/meta');
        expect(fieldsEntries.length).toBeGreaterThan(0);
        expect(fieldsEntries.every(entry => entry.wireStatus === 304 || entry.fromDiskCache)).toBe(true);
        expect(fieldEntries.length).toBeGreaterThan(0);
        expect(fieldEntries.every(entry => entry.wireStatus === 304 || entry.fromDiskCache)).toBe(true);
        expect(metaEntries.length).toBeGreaterThan(0);
        expect(metaEntries.some(entry => entry.wireStatus === 200)).toBe(true);

        const updatedDateLastChat = await page.evaluate(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId].date_last_chat;
        });
        expect(updatedDateLastChat).toBeGreaterThan(previousDateLastChat);
    });

    test('preserves raw data.name with HTML/ampersands, reads V2-first, writes V2-only, and escapes popup sinks', async ({ page }) => {
        const specialName = 'Tom & Jerry <img src=x>';
        const seed = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
        const specialAvatar = 'SpecialNameCard.png';
        writeFileSync(join(server.dataRoot, 'default-user', 'characters', specialAvatar), writePngCard(seed, JSON.stringify({
            spec: 'chara_card_v2',
            spec_version: '2.0',
            chat: 'SpecialNameCard - 2026-01-01@00h00m00s000ms',
            data: {
                name: specialName,
                description: 'Initial V2 description.',
                personality: 'Playful.',
                scenario: 'Kitchen chase.',
                first_mes: 'Initial V2 greeting.',
                mes_example: '',
                tags: ['chase'],
                extensions: { talkativeness: 0.5, fav: false },
            },
        })));

        await awaitMainUI(page, server.baseURL);
        await selectCharacterByName(page, specialName);
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return Boolean(context.characters[context.characterId]?.json_data);
        }, { timeout: 20_000 });

        const { avatar, rawDataName } = await page.evaluate(() => {
            const context = window.Luker.getContext();
            const character = context.characters[context.characterId];
            return {
                avatar: character.avatar,
                rawDataName: character.data?.name,
            };
        });
        expect(rawDataName).toBe(specialName);

        const patchResponse = page.waitForResponse(response =>
            response.url().includes('/api/characters/patch') && response.request().method() === 'POST');
        await editSelectedCharacterFields(page, { description: 'Edited without touching name.' });
        expect((await patchResponse).status()).toBe(200);
        await page.waitForFunction(() => {
            const context = window.Luker.getContext();
            return context.characters[context.characterId]?.data?.description === 'Edited without touching name.';
        }, { timeout: 10_000 });
        const savedOnDisk = JSON.parse(readPngCard(readFileSync(join(server.dataRoot, 'default-user', 'characters', avatar))));
        expect(savedOnDisk.data.name).toBe(specialName);
        expect(savedOnDisk.data.description).toBe('Edited without touching name.');

        await page.evaluate(async () => {
            const context = window.Luker.getContext();
            await context.updateCharacterData(context.characterId, {
                first_mes: 'Fresh V2 greeting.',
                description: 'Fresh V2 description.',
            }, { persist: false });
        });
        const firstMessageField = await page.evaluate(() => window.Luker.getContext().getCharacterCardFields().firstMessage);
        expect(firstMessageField).toBe('Fresh V2 greeting.');

        await page.locator('#send_textarea').fill('/char-get return=pipe | /setvar key=v2_char_probe');
        await page.locator('#send_but:not(.displayNone)').waitFor({ state: 'visible', timeout: 30_000 });
        await page.locator('#send_but').click();
        await page.waitForFunction(() => {
            const raw = window.Luker.getContext().chatMetadata?.variables?.v2_char_probe;
            return typeof raw === 'string' && raw.includes('Fresh V2 greeting.');
        }, { timeout: 10_000 });
        const charGetPayload = await page.evaluate(() => JSON.parse(window.Luker.getContext().chatMetadata.variables.v2_char_probe));
        expect(charGetPayload.name).toBe(specialName);
        expect(charGetPayload.first_mes).toBe('Fresh V2 greeting.');
        expect(charGetPayload.description).toBe('Fresh V2 description.');

        const mergeRequestPromise = page.waitForRequest(request =>
            new URL(request.url()).pathname === '/api/characters/merge-attributes' && request.method() === 'POST');
        const mergeResponsePromise = page.waitForResponse(response =>
            new URL(response.url()).pathname === '/api/characters/merge-attributes' && response.request().method() === 'POST');
        await page.locator('#send_textarea').fill('/char-update description="Slash V2 update" favorite=true talkativeness=0.8');
        await page.locator('#send_but').click();
        const mergeBody = JSON.parse((await mergeRequestPromise).postData() || '{}');
        expect((await mergeResponsePromise).ok()).toBe(true);
        expect(mergeBody.data?.description).toBe('Slash V2 update');
        expect(mergeBody.data?.extensions?.fav).toBe(true);
        expect(mergeBody.data?.extensions?.talkativeness).toBe(0.8);
        expect(mergeBody.description).toBeUndefined();
        expect(mergeBody.fav).toBeUndefined();
        expect(mergeBody.talkativeness).toBeUndefined();
        expect(mergeBody.name).toBeUndefined();

        const updateToast = page.locator('.toast-message').filter({ hasText: specialName }).first();
        await expect(updateToast).toBeVisible({ timeout: 10_000 });
        await expect(updateToast).not.toContainText('&amp;');
        await expect(updateToast).not.toContainText('&lt;');

        await page.locator('#send_textarea').fill(`/char-get char="${specialName}" field=fav | /setvar key=v2_fav_probe`);
        await page.locator('#send_but').click();
        await page.waitForFunction(() => window.Luker.getContext().chatMetadata?.variables?.v2_fav_probe === 'true', { timeout: 10_000 });

        await page.locator('#send_textarea').fill(`/char-delete char="${specialName}"`);
        await page.locator('#send_but').click();
        const confirmDialog = page.locator('dialog.popup[open]').last();
        await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
        await expect(confirmDialog.locator('.popup-content img')).toHaveCount(0);
        await expect(confirmDialog.locator('.popup-content')).toContainText(specialName);
        await confirmDialog.locator('.popup-button-cancel').click();
        await expect(confirmDialog).toBeHidden();
    });
});

// ---------------------------------------------------------------------------
// 4. World books and quick replies loaded through domain resources
// ---------------------------------------------------------------------------
test('loads world books and quick replies through domain resources', async ({ page, resources }) => {
    const BOOK = 'Cache Ledger';
    const SENTINEL = 'The ledger records every revalidated resource.';
    const QR_SET = 'cache-set';

    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'resource-documents',
        extraConfig: { storage: { mode: 'fs' } },
    });

    await awaitMainUI(page, server.baseURL);
    await page.waitForFunction(() => !!globalThis.quickReplyApi, { timeout: 30_000 });
    await importWorldDocument(page, BOOK, {
        entries: {
            0: {
                uid: 0,
                key: ['ledger'],
                keysecondary: [],
                comment: 'cache sentinel',
                content: SENTINEL,
                constant: false,
                selective: true,
                order: 100,
                position: 0,
            },
        },
    });
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'qr--settings');
    const chooser = page.waitForEvent('filechooser');
    await page.locator('#qr--set-import').click();
    const saved = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/quick-replies/save' && response.request().method() === 'POST');
    await (await chooser).setFiles({
        name: `${QR_SET}.json`,
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({
            version: 2,
            name: QR_SET,
            idIndex: 1,
            disableSend: false,
            placeBeforeInput: false,
            injectInput: false,
            qrList: [{
                id: 1,
                label: 'Recite',
                icon: '',
                showLabel: true,
                message: 'The ledger is open.',
                title: 'Recite the ledger',
            }],
        })),
    });
    expect((await saved).ok()).toBe(true);
    await expect(page.locator('#qr--set')).toHaveValue(QR_SET);

    const savedSet = JSON.parse(readFileSync(
        join(server.dataRoot, 'default-user', 'QuickReplies', `${QR_SET}.json`), 'utf8'));
    expect(savedSet.qrList).toHaveLength(1);

    const requests = [];
    page.on('request', request => requests.push(request.url()));

    await awaitMainUI(page, server.baseURL);
    await page.waitForFunction(() => !!globalThis.quickReplyApi, { timeout: 30_000 });
    await selectWorldBook(page, BOOK);
    const entry = page.locator('#world_popup_entries_list .world_entry[uid="0"]');
    const content = entry.locator('textarea[name="content"]');
    if (!await content.isVisible()) await entry.locator('.wi-entry-toggle').click();
    await expect(content).toHaveValue(SENTINEL);

    const loadedSet = await page.evaluate((name) => {
        const set = globalThis.quickReplyApi.getSetByName(name);
        return set ? { name: set.name, replies: set.qrList.map(qr => qr.label) } : null;
    }, QR_SET);
    expect(loadedSet).toEqual({ name: QR_SET, replies: ['Recite'] });
    await openExtensionsDrawer(page);
    await openInlineDrawer(page, 'qr--settings');
    await page.locator('#qr--set').selectOption(QR_SET);
    await expect(page.locator('#qr--set-qrList .qr--set-itemLabel')).toHaveValue('Recite');

    expect(requests.some(url => url.includes('/api/settings/fields?'))).toBe(true);
    expect(requests.some(url => url.includes('/api/settings/field?'))).toBe(true);
    expect(requests.some(url => url.includes('/api/worldinfo/get?'))).toBe(true);
    expect(requests.some(url => url.includes('/api/resources/catalog?'))).toBe(true);
    expect(requests.some(url => url.includes('/api/quick-replies/get?'))).toBe(true);
    expect(requests.some(url => url.endsWith('/api/settings/get'))).toBe(false);
});

// ---------------------------------------------------------------------------
// 5. Settings field revalidation & lazy preset/template hydration
// ---------------------------------------------------------------------------
test.describe.serial('settings field cache and lazy template hydration', () => {
    let scope;
    let server;

    test.beforeAll(async ({ workerResources }) => {
        scope = await workerResources.child({ kind: 'scenario', label: 'resource-cache-settings' });
        server = await startServer({
            scope,
            batchKey: 'server',
            scenarioId: 'resource-settings',
            extraConfig: { storage: { mode: 'fs' } },
        });
    });

    test.afterAll(async () => {
        await scope?.dispose();
    });

    test('revalidates unchanged settings fields after a real toggle', async ({ page }) => {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Network.enable');
        const network = [];
        const requestHeaders = new Map();
        cdp.on('Network.requestWillBeSentExtraInfo', event => {
            requestHeaders.set(event.requestId, event.headers);
        });
        cdp.on('Network.responseReceived', event => {
            network.push({
                url: event.response.url,
                requestId: event.requestId,
                status: event.response.status,
                fromDiskCache: event.response.fromDiskCache,
            });
        });

        await awaitMainUI(page, server.baseURL);
        await page.locator('dialog.popup[open] .popup-button-ok').first().click({ timeout: 2000 }).catch(() => {});

        const drawer = page.locator('#advanced-formatting-button');
        if (await drawer.locator('.drawer-icon.closedIcon').count()) {
            await drawer.locator('.drawer-toggle').click();
        }
        const toggle = page.locator('#trim_spaces');
        await toggle.scrollIntoViewIfNeeded();

        const initiallyChecked = await toggle.isChecked();
        const firstSaveResponse = page.waitForResponse(response =>
            response.url().includes('/api/settings/') && response.request().method() === 'POST');
        await toggle.setChecked(!initiallyChecked);
        expect((await firstSaveResponse).ok()).toBe(true);

        const secondSaveResponse = page.waitForResponse(response =>
            response.url().includes('/api/settings/patch') && response.request().method() === 'POST');
        await toggle.setChecked(initiallyChecked);
        expect((await secondSaveResponse).ok()).toBe(true);

        const thirdSaveResponse = page.waitForResponse(response =>
            response.url().includes('/api/settings/patch') && response.request().method() === 'POST');
        await toggle.setChecked(!initiallyChecked);
        expect((await thirdSaveResponse).ok()).toBe(true);

        const reloadMarker = network.length;
        await reloadAndAwait(page, server.baseURL);

        await expect(toggle).toBeChecked({ checked: !initiallyChecked });
        const reloadNetwork = network.slice(reloadMarker);
        expect(reloadNetwork.some(entry => entry.url.includes('/api/settings/fields?'))).toBe(true);
        const reloadFields = reloadNetwork.filter(entry => entry.url.includes('/api/settings/field?'));
        expect(reloadFields.length).toBeGreaterThan(0);
        expect(reloadFields.some(entry => {
            const headers = requestHeaders.get(entry.requestId) || {};
            return entry.fromDiskCache || Boolean(headers['If-None-Match']);
        })).toBe(true);
        expect(reloadNetwork.some(entry => entry.url.endsWith('/api/settings/get'))).toBe(false);
    });

    test('hydrates non-selected OpenAI preset on demand via UI selection without speculative boot preload', async ({ page }) => {
        const presetDir = join(server.dataRoot, 'default-user', 'OpenAI Settings');
        mkdirSync(presetDir, { recursive: true });
        writeFileSync(join(presetDir, 'Secondary_A.json'), JSON.stringify({
            temperature: 1.23,
            openai_max_context: 4096,
            openai_max_tokens: 300,
        }));

        const requestOrder = [];
        page.on('request', request => {
            requestOrder.push(request.url());
        });

        await awaitMainUI(page, server.baseURL);

        const activePresetFetches = requestOrder.filter(url =>
            url.includes('/api/presets/envelope?') && url.includes('apiId=openai') && url.includes('name=Default'));
        expect(activePresetFetches).toHaveLength(1);
        expect(requestOrder.filter(url =>
            url.includes('/api/presets/envelope?') && url.includes('apiId=openai') && url.includes('name=Secondary_A'))).toHaveLength(0);

        await page.locator('#API-status-top').click();
        await expect(page.locator('#main_api')).toBeVisible();
        await page.locator('#main_api').selectOption('openai');
        await ensureOaiDrawerOpen(page);
        await expect(lukerSelectTrigger(page.locator('#settings_preset_openai'))).toBeVisible({ timeout: 5000 });
        await selectLukerOption(page, page.locator('#settings_preset_openai'), { label: 'Secondary_A' });

        await expect.poll(async () => Number(await page.locator('#temp_counter_openai').inputValue()), { timeout: 10_000 })
            .toBeCloseTo(1.23, 5);
        expect(requestOrder.filter(url =>
            url.includes('/api/presets/envelope?') && url.includes('apiId=openai') && url.includes('name=Secondary_A'))).toHaveLength(1);
    });

    test('lazy-loads non-selected formatting templates and movingUI at bootstrap and hydrates on UI selection', async ({ page }) => {
        const contextDir = join(server.dataRoot, 'default-user', 'context');
        const instructDir = join(server.dataRoot, 'default-user', 'instruct');
        const syspromptDir = join(server.dataRoot, 'default-user', 'sysprompt');
        const reasoningDir = join(server.dataRoot, 'default-user', 'reasoning');
        mkdirSync(contextDir, { recursive: true });
        mkdirSync(instructDir, { recursive: true });
        mkdirSync(syspromptDir, { recursive: true });
        mkdirSync(reasoningDir, { recursive: true });

        writeFileSync(join(contextDir, 'LazyContext_E2E.json'), JSON.stringify({
            name: 'LazyContext_E2E',
            story_string: 'LAZY_CONTEXT_STORY_MARKER {{system}}',
            example_separator: '***',
            chat_start: '***',
        }));
        writeFileSync(join(instructDir, 'LazyInstruct_E2E.json'), JSON.stringify({
            name: 'LazyInstruct_E2E',
            input_sequence: 'LAZY_INSTRUCT_INPUT:',
            output_sequence: 'LAZY_INSTRUCT_OUTPUT:',
        }));
        writeFileSync(join(syspromptDir, 'LazySysprompt_E2E.json'), JSON.stringify({
            name: 'LazySysprompt_E2E',
            content: 'LAZY_SYSPROMPT_CONTENT_MARKER',
        }));
        writeFileSync(join(reasoningDir, 'LazyReasoning_E2E.json'), JSON.stringify({
            name: 'LazyReasoning_E2E',
            prefix: '<lazy-think>',
            suffix: '</lazy-think>',
            separator: '\n',
        }));

        const requests = [];
        page.on('request', (request) => {
            requests.push(request.url());
        });

        await awaitMainUI(page, server.baseURL);

        expect(requests.some(url => url.includes('/api/moving-ui/get?'))).toBe(false);
        expect(requests.some(url => url.includes('LazyContext_E2E'))).toBe(false);
        expect(requests.some(url => url.includes('LazyInstruct_E2E'))).toBe(false);
        expect(requests.some(url => url.includes('LazySysprompt_E2E'))).toBe(false);
        expect(requests.some(url =>
            url.includes('/api/presets/envelope?') && url.includes('apiId=reasoning') && url.includes('LazyReasoning_E2E'))).toBe(false);

        const drawer = page.locator('#advanced-formatting-button');
        if (await drawer.locator('.drawer-icon.closedIcon').count()) {
            await drawer.locator('.drawer-toggle').click();
        }

        const selectVisibleTemplate = async (selectId, optionText) => {
            const selectEl = page.locator(`#${selectId}`);
            if (await lukerSelectTrigger(selectEl).count()) {
                await selectLukerOption(page, selectEl, { label: optionText });
            } else {
                await selectEl.selectOption(optionText);
            }
        };

        await selectVisibleTemplate('context_presets', 'LazyContext_E2E');
        await expect(page.locator('#context_story_string')).toHaveValue(/LAZY_CONTEXT_STORY_MARKER/, { timeout: 10_000 });
        expect(requests.filter(url => url.includes('/api/presets/envelope?') && url.includes('apiId=context') && url.includes('LazyContext_E2E'))).toHaveLength(1);

        await selectVisibleTemplate('instruct_presets', 'LazyInstruct_E2E');
        await expect(page.locator('#instruct_input_sequence')).toHaveValue('LAZY_INSTRUCT_INPUT:', { timeout: 10_000 });
        expect(requests.filter(url => url.includes('/api/presets/envelope?') && url.includes('apiId=instruct') && url.includes('LazyInstruct_E2E'))).toHaveLength(1);

        await selectVisibleTemplate('sysprompt_select', 'LazySysprompt_E2E');
        await expect(page.locator('#sysprompt_content')).toHaveValue('LAZY_SYSPROMPT_CONTENT_MARKER', { timeout: 10_000 });
        expect(requests.filter(url => url.includes('/api/presets/envelope?') && url.includes('apiId=sysprompt') && url.includes('LazySysprompt_E2E'))).toHaveLength(1);

        await page.locator('summary[data-i18n="Reasoning Formatting"]').click();
        await selectVisibleTemplate('reasoning_select', 'LazyReasoning_E2E');
        await expect(page.locator('#reasoning_prefix')).toHaveValue('<lazy-think>', { timeout: 10_000 });
        expect(requests.filter(url => url.includes('/api/presets/envelope?') && url.includes('apiId=reasoning') && url.includes('LazyReasoning_E2E'))).toHaveLength(1);
    });

    test('recovers cleanly at cold bootstrap when the saved OpenAI preset was deleted externally', async ({ page }) => {
        const presetDir = join(server.dataRoot, 'default-user', 'OpenAI Settings');
        const settingsPath = join(server.dataRoot, 'default-user', 'settings.json');
        mkdirSync(presetDir, { recursive: true });
        writeFileSync(join(presetDir, 'Surviving_Preset.json'), JSON.stringify({
            temperature: 0.66,
            openai_max_context: 4096,
            openai_max_tokens: 300,
        }));

        const currentSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
        currentSettings.main_api = 'openai';
        currentSettings.oai_settings = {
            ...(currentSettings.oai_settings || {}),
            preset_settings_openai: 'Deleted_External_Preset',
            global_preset_settings_openai: 'Deleted_External_Preset',
        };
        writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 4));
        rmSync(join(presetDir, 'Deleted_External_Preset.json'), { force: true });

        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(err));

        await awaitMainUI(page, server.baseURL);

        const state = await page.evaluate(async () => {
            const { getPresetManager } = await import('/scripts/preset-manager.js');
            const pm = getPresetManager('openai');
            const selectedName = pm.getSelectedPresetName();
            const list = pm.getPresetList();
            const idx = list.preset_names[selectedName];
            return {
                selectedName,
                hasHydratedBody: Boolean(Number.isInteger(idx) && list.presets[idx] && typeof list.presets[idx] === 'object'),
            };
        });

        expect(pageErrors).toEqual([]);
        expect(state.selectedName).toBeTruthy();
        expect(state.selectedName).not.toBe('Deleted_External_Preset');
        expect(state.hasHydratedBody).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// 6. Character, chat, and preset state GET cache & overlapping-write invalidation retry
// ---------------------------------------------------------------------------
test('restores character and chat state through cached GET resources', async ({ page, resources }) => {
    const NAME = 'State Reader';
    const CARD_APP_ENTRY = `
export async function init(ctx) {
    const output = document.createElement('pre');
    output.id = 'resource-state-result';
    const presetTarget = { collection: 'openai', name: 'Default' };
    const presetOptions = { target: presetTarget };
    const read = async () => ({
        characterGet: await ctx.getCharacterState('example'),
        chatGet: await ctx.getChatState('example'),
    });
    const write = document.createElement('button');
    write.type = 'button';
    write.textContent = 'Save reader state';
    write.addEventListener('click', async () => {
        const characterSet = await ctx.setCharacterState('example', { enabled: true });
        const chatSet = await ctx.updateChatState('example', () => ({ cursor: 4 }));
        const overlapSeed = {
            character: await ctx.setCharacterState('overlap', { revision: 'old' }),
            chat: await ctx.updateChatState('overlap', () => ({ revision: 'old' })),
            preset: await ctx.lukerContext.presets.state.update('overlap', () => ({ revision: 'old' }), presetOptions),
            unaffected: await ctx.setCharacterState('unaffected', { retained: true }),
        };
        output.textContent = JSON.stringify({ characterSet, chatSet, overlapSeed, ...await read() });
    });
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.textContent = 'Read reader state';
    refresh.addEventListener('click', async () => {
        output.textContent = JSON.stringify(await read());
    });
    ctx.container.append(write, refresh, output);
    const readOverlap = async () => {
        const [character, chat, preset] = await Promise.all([
            ctx.getCharacterState('overlap'),
            ctx.getChatState('overlap'),
            ctx.lukerContext.presets.state.get('overlap', presetOptions),
        ]);
        return { character, chat, preset };
    };
    for (const [label, id, action] of [
        ['Start overlapping reads', 'pending', readOverlap],
        ['Read changed state', 'fresh', readOverlap],
        ['Read unaffected state', 'unaffected', () => ctx.getCharacterState('unaffected')],
        ['Mutate overlapping state', 'mutation', async () => ({
            character: await ctx.setCharacterState('OVERLAP', { revision: 'new' }),
            chat: await ctx.deleteChatState('OVERLAP'),
            preset: await ctx.lukerContext.presets.state.deleteAll(presetTarget),
        })],
    ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        const result = document.createElement('pre');
        result.id = 'resource-state-' + id;
        button.addEventListener('click', async () => {
            const pending = action();
            result.textContent = 'reading';
            result.textContent = JSON.stringify(await pending);
        });
        ctx.container.append(button, result);
    }
}
`;

    const server = await startServer({
        scope: resources,
        batchKey: 'server',
        scenarioId: 'resource-state',
        extraConfig: { storage: { mode: 'fs' } },
    });
    const tmpDir = (await resources.directory('resource-state')).path;
    const seed = readFileSync(resolve(REPO_ROOT, 'default/content/default_Seraphina.png'));
    const pngPath = join(tmpDir, 'state-reader.png');
    writeFileSync(pngPath, writePngCard(seed, JSON.stringify({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: NAME,
            description: 'Writes state through the public context.',
            first_mes: 'State is ready.',
            extensions: {
                card_app: { enabled: true, entry: 'index.js', files: { 'index.js': CARD_APP_ENTRY } },
            },
        },
    })));

    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    const network = [];
    const requestHeaders = new Map();
    cdp.on('Network.requestWillBeSentExtraInfo', event => {
        requestHeaders.set(event.requestId, event.headers);
    });
    cdp.on('Network.responseReceived', event => {
        network.push({
            url: event.response.url,
            requestId: event.requestId,
            status: event.response.status,
            fromDiskCache: event.response.fromDiskCache,
        });
    });

    const requests = [];
    page.on('request', request => requests.push({
        method: request.method(),
        path: new URL(request.url()).pathname,
    }));

    await awaitMainUI(page, server.baseURL);
    await importCharacterFile(page, { filePath: pngPath, expectedName: NAME });
    await selectCharacterByName(page, NAME);
    await page.waitForFunction(() => window.Luker.getContext().chat.length > 0);
    await approveCardAppTrustPopup(page);

    const output = page.locator('#resource-state-result');
    await page.getByRole('button', { name: 'Read reader state', exact: true }).click();
    await expect(output).not.toBeEmpty();
    await page.getByRole('button', { name: 'Save reader state', exact: true }).click();
    await expect(output).toContainText('characterSet');
    const written = JSON.parse(await output.textContent());
    expect(written.characterSet.ok).toBe(true);
    expect(written.characterGet).toEqual({ ok: true, state: { enabled: true } });
    expect(written.chatSet.ok).toBe(true);
    expect(written.chatGet).toEqual({ ok: true, state: { cursor: 4 } });
    for (const seeded of Object.values(written.overlapSeed)) expect(seeded.ok).toBe(true);
    expect(requests.some(request => request.method === 'GET' && request.path === '/api/characters/state/get')).toBe(true);
    expect(requests.some(request => request.method === 'GET' && request.path === '/api/chats/state/get')).toBe(true);
    expect(requests.some(request => request.method === 'POST' && request.path === '/api/characters/state/get')).toBe(false);
    expect(requests.some(request => request.method === 'POST' && request.path === '/api/chats/state/get')).toBe(false);

    const reloadMarker = network.length;
    const chatId = await page.evaluate(() => window.Luker.getContext().getCurrentChatId());
    await reloadAndAwait(page, server.baseURL);
    await selectCharacterByName(page, NAME);
    await page.waitForFunction(() => window.Luker.getContext().chat.length > 0);
    await page.locator('#card-app-menu-btn').click();
    await page.locator('#option_select_chat').click();
    const savedChat = page.locator('.select_chat_block_wrapper', {
        has: page.locator('.select_chat_block_filename', { hasText: chatId }),
    });
    await expect(savedChat).toHaveCount(1);
    await savedChat.locator('.select_chat_block').click();
    await page.locator('#shadow_select_chat_popup').waitFor({ state: 'hidden' });
    expect(await page.evaluate(() => window.Luker.getContext().getCurrentChatId())).toBe(chatId);
    await page.getByRole('button', { name: 'Read reader state', exact: true }).click();
    await expect(output).not.toBeEmpty();
    const restored = JSON.parse(await output.textContent());
    expect(restored.characterGet).toEqual({ ok: true, state: { enabled: true } });
    expect(restored.chatGet).toEqual({ ok: true, state: { cursor: 4 } });

    const reloadNetwork = network.slice(reloadMarker);
    const stateReads = reloadNetwork.filter(entry => entry.url.includes('/api/characters/state/get?'));
    expect(stateReads.length).toBeGreaterThan(0);
    expect(stateReads.some(entry => {
        const headers = requestHeaders.get(entry.requestId) || {};
        return entry.fromDiskCache || Boolean(headers['If-None-Match']);
    })).toBe(true);

    const held = new Map();
    const interceptionErrors = [];
    let holding = true;
    const onPaused = event => {
        if (holding) {
            held.set(`${new URL(event.request.url).pathname}:${new URL(event.request.url).searchParams.get('namespace')}`, event);
        } else {
            cdp.send('Fetch.continueResponse', { requestId: event.requestId })
                .catch(error => {
                    // Mutations with pre-write and post-write invalidation can abort an
                    // intermediate `overlap` retry between `Fetch.requestPaused` and `continueResponse`.
                    if (!event.request.url.includes('namespace=unaffected') && /Invalid InterceptionId/i.test(String(error?.message || error))) {
                        return;
                    }
                    interceptionErrors.push(error.message);
                });
        }
    };
    cdp.on('Fetch.requestPaused', onPaused);
    await cdp.send('Fetch.enable', {
        patterns: [
            { urlPattern: '*/api/*/state/get?*namespace=overlap', requestStage: 'Response' },
            { urlPattern: '*/api/*/state/get?*namespace=unaffected', requestStage: 'Response' },
        ],
    });
    const fresh = page.locator('#resource-state-fresh');
    const pending = page.locator('#resource-state-pending');
    try {
        await page.getByRole('button', { name: 'Start overlapping reads', exact: true }).click();
        await page.getByRole('button', { name: 'Read unaffected state', exact: true }).click();
        await expect.poll(() => held.size).toBe(4);
        holding = false;
        for (const event of held.values()) {
            expect(event.responseStatusCode).toBe(200);
            const body = await cdp.send('Fetch.getResponseBody', { requestId: event.requestId });
            const envelope = JSON.parse(body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body);
            expect(envelope).toEqual({
                ok: true,
                data: event.request.url.includes('namespace=unaffected') ? { retained: true } : { revision: 'old' },
            });
        }
        await page.getByRole('button', { name: 'Mutate overlapping state', exact: true }).click();
        const mutation = page.locator('#resource-state-mutation');
        await expect(mutation).toContainText('character');
        for (const result of Object.values(JSON.parse(await mutation.textContent()))) expect(result.ok).toBe(true);
        await expect(pending).toContainText('character');
        await expect(page.locator('#resource-state-unaffected')).toHaveText('reading');
        await page.getByRole('button', { name: 'Read changed state', exact: true }).click();
        await expect(fresh).toContainText('character');
        await expect(page.locator('#resource-state-unaffected')).toHaveText('reading');
    } finally {
        await cdp.send('Fetch.disable');
        cdp.off('Fetch.requestPaused', onPaused);
        await cdp.detach();
    }
    const changed = {
        character: { ok: true, state: { revision: 'new' } },
        chat: { ok: true, state: null },
        preset: { ok: true, state: null },
    };
    expect(JSON.parse(await fresh.textContent())).toEqual(changed);
    expect(JSON.parse(await pending.textContent())).toEqual(changed);
    const unaffected = page.locator('#resource-state-unaffected');
    await expect(unaffected).toContainText('retained');
    expect(JSON.parse(await unaffected.textContent())).toEqual({ ok: true, state: { retained: true } });
    await page.getByRole('button', { name: 'Read changed state', exact: true }).click();
    await expect(fresh).toContainText('character');
    expect(JSON.parse(await fresh.textContent())).toEqual(changed);
    expect(interceptionErrors).toEqual([]);
});
