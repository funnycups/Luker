import { test, expect } from '../../harness/playwright.js';
import { startServer } from '../../harness/server.js';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { awaitMainUI, reloadAndAwait, selectCharacterByName } from '../_lib/page.js';
import { editSelectedCharacterFields, importCharacterFile } from '../_lib/ui-character.js';
import { write as writePngCard, read as readPngCard } from '../../../src/character-card-parser.js';

let fileScope;

test.beforeAll(async ({ workerResources }, testInfo) => {
    fileScope = await workerResources.scenario(testInfo.file);
});

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NAME = 'Resource Reader';
const SENTINEL = 'cache-sensitive-extension-value';

let server;
let tmpDir;
let pngPath;

test.beforeAll(async () => {
    server = await startServer({ scope: fileScope,
        batchKey: 'server',
        scenarioId: 'resource-character',
        extraConfig: { storage: { mode: 'fs' } },
    });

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
    await page.waitForTimeout(20);
    const chatWriteResponse = page.waitForResponse(response => {
        const pathname = new URL(response.url()).pathname;
        return (pathname === '/api/chats/append' || pathname === '/api/chats/save' || pathname === '/api/chats/patch')
            && response.request().method() === 'POST';
    });
    await page.locator('#send_textarea').fill('/sendas name="Visitor" Checking cache stability after chat save.');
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
