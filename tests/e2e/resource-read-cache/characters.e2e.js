import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { awaitMainUI, reloadAndAwait, selectCharacterByName } from '../_lib/page.js';
import { bootstrapCustomBackend, markOnboarded } from '../_lib/fixtures.js';
import { startMockLLM } from '../_lib/mockLLM.js';
import { editSelectedCharacterFields, importCharacterFile } from '../_lib/ui-character.js';
import { write as writePngCard, read as readPngCard } from '../../../src/character-card-parser.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NAME = 'Resource Reader';
const SENTINEL = 'cache-sensitive-extension-value';

let fileScope;
let server;
let mock;
let tmpDir;
let pngPath;

test.beforeAll(async ({ workerResources }, testInfo) => {
    fileScope = await workerResources.scenario(testInfo.file);
    mock = await startMockLLM({ scriptedReplies: ['Acknowledged.'] });
    server = await startServer({
        scope: fileScope,
        batchKey: 'server',
        scenarioId: 'resource-character',
        extraConfig: { storage: { mode: 'fs' } },
    });
    markOnboarded({ dataRoot: server.dataRoot });
    bootstrapCustomBackend({ dataRoot: server.dataRoot, baseURL: mock.baseURL });

    tmpDir = (await fileScope.directory('resource-character')).path;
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
});

test('loads a complete character from source fields and runtime meta', async ({ page }) => {
    await awaitMainUI(page, server.baseURL);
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

    const requests = [];
    page.on('request', request => requests.push(new URL(request.url())));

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

    // Sending a user message saves the chat and advances `date_last_chat` without touching the card PNG.
    // After reload, /fields and every /field must revalidate with HTTP 304 while only /meta returns 200.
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

    // Editing another field through the editor must not corrupt data.name on disk to `&amp;`.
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

    // Updating V2 fields via updateCharacterData must be reflected by core getters and /char-get even if root is stale.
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

    // /char-update must send V2-only payload to /api/characters/merge-attributes without legacy root duplication.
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

    // Toast notifications use textContent (escapeHtml: true globally) and must not double-escape `&` or `<`.
    const updateToast = page.locator('.toast-message').filter({ hasText: specialName }).first();
    await expect(updateToast).toBeVisible({ timeout: 10_000 });
    await expect(updateToast).not.toContainText('&amp;');
    await expect(updateToast).not.toContainText('&lt;');

    // Looking up by raw data.name with `&` and HTML tags and querying `field=fav` must read V2 data.extensions.fav.
    await page.locator('#send_textarea').fill(`/char-get char="${specialName}" field=fav | /setvar key=v2_fav_probe`);
    await page.locator('#send_but').click();
    await page.waitForFunction(() => window.Luker.getContext().chatMetadata?.variables?.v2_fav_probe === 'true', { timeout: 10_000 });

    // /char-delete confirmation dialog must escape HTML tags in raw data.name (no injected <img> element).
    await page.locator('#send_textarea').fill(`/char-delete char="${specialName}"`);
    await page.locator('#send_but').click();
    const confirmDialog = page.locator('dialog.popup[open]').last();
    await expect(confirmDialog).toBeVisible({ timeout: 10_000 });
    await expect(confirmDialog.locator('.popup-content img')).toHaveCount(0);
    await expect(confirmDialog.locator('.popup-content')).toContainText(specialName);
    await confirmDialog.locator('.popup-button-cancel').click();
    await expect(confirmDialog).toBeHidden();
});
