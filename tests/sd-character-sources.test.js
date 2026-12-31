// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { describe, test, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals';

import '../src/fetch-patch.js';
import { Jimp, JimpMime } from '../src/jimp.js';

const fetchMock = jest.fn();
jest.unstable_mockModule('../src/net/fetch.js', () => ({
    default: fetchMock,
}));

let router;
let getUntrustedRequestAgent;
let server;
let baseUrl;
let tempRoot;
let directories;
let validPortraitPng;
let tinyIconPng;
let pixelBombPng;

function makeSolidGrayscalePng(width, height) {
    const chunk = (type, data) => {
        const typeBuf = Buffer.from(type, 'ascii');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeUInt32BE(data.length, 0);
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
        return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 1;
    ihdr[9] = 0;
    const rawScanlines = Buffer.alloc((1 + Math.ceil(width / 8)) * height);
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(rawScanlines, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-char-sources-'));
    directories = {
        root: tempRoot,
        userImages: path.join(tempRoot, 'user', 'images'),
        characters: path.join(tempRoot, 'characters'),
        avatars: path.join(tempRoot, 'User Avatars'),
    };
    fs.mkdirSync(path.join(directories.userImages, '_studio'), { recursive: true });
    fs.mkdirSync(directories.characters, { recursive: true });
    fs.mkdirSync(directories.avatars, { recursive: true });

    const img128 = new Jimp({ width: 128, height: 192, color: 0x4488ccff });
    validPortraitPng = Buffer.from(await img128.getBuffer(JimpMime.png));

    const img16 = new Jimp({ width: 16, height: 16, color: 0xff0000ff });
    tinyIconPng = Buffer.from(await img16.getBuffer(JimpMime.png));

    fs.writeFileSync(path.join(directories.userImages, '_studio', 'draft_oc.png'), validPortraitPng);
    pixelBombPng = makeSolidGrayscalePng(12000, 12000);
    fs.writeFileSync(path.join(directories.userImages, '_studio', 'pixel_bomb.png'), pixelBombPng);

    ({ router } = await import('../src/endpoints/sd-character-sources.js'));
    ({ getUntrustedRequestAgent } = await import('../src/private-request-filter.js'));
    const express = (await import('express')).default;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { directories };
        next();
    });
    app.use('/api/sd/character-sources', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
    if (server) {
        await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
});

beforeEach(() => {
    fetchMock.mockReset();
});

function postJson(pathname, body) {
    return globalThis.fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

describe('POST /api/sd/character-sources/search', () => {
    test('queries Bangumi character endpoint and returns structured candidates + grep-style formattedLines', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
                data: [
                    {
                        id: 4201,
                        name: '星野凛',
                        summary: '身披深蓝斗篷的巡星骑士。',
                        images: { large: 'https://lain.bgm.tv/pic/crt/l/42/01/4201.jpg' },
                        infobox: [
                            { key: '简体中文名', value: '星野凛' },
                            { key: '别名', value: [{ v: 'Hoshino Rin' }, { v: 'Starlight' }] },
                        ],
                    },
                ],
            }),
        });

        const res = await postJson('/api/sd/character-sources/search', {
            source: 'bangumi',
            query: '星野凛',
            work: '巡星记',
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.candidates).toHaveLength(1);
        expect(body.candidates[0]).toMatchObject({
            name: '星野凛',
            aliases: expect.arrayContaining(['Hoshino Rin', 'Starlight']),
            imageUrls: ['https://lain.bgm.tv/pic/crt/l/42/01/4201.jpg'],
            pageUrl: 'https://bgm.tv/character/4201',
        });
        expect(body.formattedLines).toContain('1: [bangumi] 星野凛');
        expect(body.formattedLines).toContain('https://lain.bgm.tv/pic/crt/l/42/01/4201.jpg');
    });

    test('validates MediaWiki host syntax and extracts original pageimages via untrusted request agent', async () => {
        for (const badHost of ['user:pass@wiki.example', 'https://wiki.example/path', 'not a host', 'localhost']) {
            const badRes = await postJson('/api/sd/character-sources/search', {
                source: 'mediawiki',
                query: 'Test',
                wikiHost: badHost,
            });
            expect(badRes.status).toBe(400);
        }
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ({
                query: {
                    pages: {
                        99: {
                            pageid: 99,
                            title: 'Celeste Vance',
                            fullurl: 'https://lore.fandom.com/wiki/Celeste_Vance',
                            extract: 'Silver-haired airship navigator.',
                            original: { source: 'https://static.wikia.nocookie.net/lore/images/celeste.png' },
                        },
                    },
                },
            }),
        });

        const okRes = await postJson('/api/sd/character-sources/search', {
            source: 'mediawiki',
            query: 'Celeste Vance',
            wikiHost: 'lore.fandom.com',
        });
        expect(okRes.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('https://lore.fandom.com/api.php?'),
            expect.objectContaining({ agent: getUntrustedRequestAgent() }),
        );
        const mediaWikiUrl = new URL(String(fetchMock.mock.calls[0][0]));
        expect(mediaWikiUrl.searchParams.get('gsrlimit')).toBe('50');
        const data = await okRes.json();
        expect(data.candidates[0]).toMatchObject({
            name: 'Celeste Vance',
            imageUrls: ['https://static.wikia.nocookie.net/lore/images/celeste.png'],
            pageUrl: 'https://lore.fandom.com/wiki/Celeste_Vance',
        });
    });

    test('normalizes Booru character query with solo filter, returns all general tags with raw frequency counts without noise blacklists or minOccurrences filtering, and fails fast on 403/challenge', async () => {
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'application/json' },
            json: async () => ([
                {
                    id: 101,
                    file_url: 'https://cdn.donmai.us/original/a1.png',
                    tag_string_character: 'celeste_vance',
                    tag_string_copyright: 'sky_chronicles',
                    tag_string_artist: 'some_artist',
                    tag_string_meta: 'highres absurdres',
                    tag_string_general: '1girl solo silver_hair amber_eyes navy_coat brass_goggles looking_at_viewer',
                },
                {
                    id: 102,
                    file_url: 'https://cdn.donmai.us/original/a2.png',
                    tag_string_character: 'celeste_vance',
                    tag_string_copyright: 'sky_chronicles',
                    tag_string_artist: 'another_artist',
                    tag_string_meta: 'highres commentary',
                    tag_string_general: '1girl solo silver_hair amber_eyes navy_coat white_background',
                },
            ]),
        });

        const res = await postJson('/api/sd/character-sources/search', {
            source: 'booru',
            booruSite: 'danbooru',
            query: 'Celeste Vance',
        });
        expect(res.status).toBe(200);
        const calledUrl = new URL(String(fetchMock.mock.calls[0][0]));
        expect(calledUrl.searchParams.get('tags')).toBe('celeste_vance solo');

        const data = await res.json();
        expect(data.candidates).toHaveLength(1);
        expect(data.candidates[0].work).toBe('sky_chronicles');
        expect(data.candidates[0].characterTag).toBe('celeste_vance');
        expect(data.candidates[0].tags).toEqual([
            '1girl',
            'amber_eyes',
            'navy_coat',
            'silver_hair',
            'solo',
            'brass_goggles',
            'looking_at_viewer',
            'white_background',
        ]);
        expect(data.candidates[0].tagCounts).toEqual({
            '1girl': 2,
            amber_eyes: 2,
            navy_coat: 2,
            silver_hair: 2,
            solo: 2,
            brass_goggles: 1,
            looking_at_viewer: 1,
            white_background: 1,
        });
        expect(data.candidates[0].tags).not.toContain('some_artist');
        expect(data.candidates[0].tags).not.toContain('highres');
        expect(data.formattedLines).toContain('character_tag=celeste_vance');
        expect(data.formattedLines).toContain('silver_hair(2)');
        expect(data.formattedLines).toContain('brass_goggles(1)');

        // Upstream 403 / anti-bot challenge returns structured error immediately without retry/bypass
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce({
            ok: false,
            status: 403,
            headers: { get: () => 'text/html' },
            text: async () => '<html>Just a moment... Enable JavaScript and cookies to continue</html>',
        });
        const blockedRes = await postJson('/api/sd/character-sources/search', {
            source: 'booru',
            booruSite: 'danbooru',
            query: 'Celeste Vance',
        });
        expect(blockedRes.status).toBe(502);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const blockedJson = await blockedRes.json();
        expect(blockedJson.code).toBe('UPSTREAM_CHALLENGE_OR_FORBIDDEN');
    });
});

describe('POST /api/sd/character-sources/fetch-image and /promote-local-image', () => {
    test('rejects HTML disguised as HTTP 200 image, rejects <64px icons, and atomically stores valid images in _references', async () => {
        // 1. HTML hotlink error page returning HTTP 200
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'text/html' },
            arrayBuffer: async () => Buffer.from('<html><body>Hotlink forbidden</body></html>', 'utf8'),
        });
        const htmlRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/hotlink.png',
            profileId: 'char_celeste',
        });
        expect(htmlRes.status).toBe(422);
        expect((await htmlRes.json()).code).toBe('INVALID_IMAGE_DATA');

        // 2. Tiny 16x16 icon rejected
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            arrayBuffer: async () => tinyIconPng,
        });
        const tinyRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/icon.png',
            profileId: 'char_celeste',
        });
        expect(tinyRes.status).toBe(422);
        expect((await tinyRes.json()).code).toBe('IMAGE_TOO_SMALL');

        // 3. Valid 128x192 portrait saved atomically under /user/images/_references/<profileId>_<sha>.png
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            arrayBuffer: async () => validPortraitPng,
        });
        const okRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org:8443/portrait.png',
            refererUrl: 'https://wiki.example.org:8443/Celeste',
            profileId: 'char_celeste',
        });
        expect(okRes.status).toBe(200);
        expect(fetchMock).toHaveBeenLastCalledWith(
            'https://img.example.org:8443/portrait.png',
            expect.objectContaining({
                agent: getUntrustedRequestAgent(),
                headers: expect.objectContaining({ Referer: 'https://wiki.example.org:8443/Celeste' }),
            }),
        );
        const saved = await okRes.json();
        expect(saved.imagePath).toMatch(/^\/user\/images\/_references\/char_celeste_[0-9a-f]{16}\.png$/);
        expect(saved.width).toBe(128);
        expect(saved.height).toBe(192);
        const diskFile = path.join(tempRoot, saved.imagePath.replace(/^\//, ''));
        expect(fs.existsSync(diskFile)).toBe(true);

        // 4. Embedded URL credentials in imageUrl or refererUrl are rejected with 400 before fetch
        fetchMock.mockClear();
        const credImageRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://alice:secret@img.example.org/portrait.png',
            profileId: 'char_celeste',
        });
        expect(credImageRes.status).toBe(400);
        const credRefRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/portrait.png',
            refererUrl: 'https://alice:secret@wiki.example.org/Celeste',
            profileId: 'char_celeste',
        });
        expect(credRefRes.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    test('promote-local-image promotes managed studio draft to _references and rejects path traversal', async () => {
        const badRes = await postJson('/api/sd/character-sources/promote-local-image', {
            sourcePath: '/user/images/../../secrets.json',
            profileId: 'char_oc',
        });
        expect(badRes.status).toBe(400);

        const okRes = await postJson('/api/sd/character-sources/promote-local-image', {
            sourcePath: '/user/images/_studio/draft_oc.png',
            profileId: 'char_oc',
        });
        expect(okRes.status).toBe(200);
        const promoted = await okRes.json();
        expect(promoted.imagePath).toMatch(/^\/user\/images\/_references\/char_oc_[0-9a-f]{16}\.png$/);
        expect(promoted.width).toBe(128);
        expect(promoted.height).toBe(192);
        expect(fs.existsSync(path.join(tempRoot, promoted.imagePath.replace(/^\//, '')))).toBe(true);
    });

    test('enforces streaming 25 MiB cap (including gzip expansion) with early stream destruction/abort and rejects 12000x12000 PNG pixel bombs with 413', async () => {
        // 1. Streaming valid portrait succeeds via response.body stream
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'image/png' : null) },
            body: Readable.from([validPortraitPng.subarray(0, 64), validPortraitPng.subarray(64)]),
        });
        const streamOkRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/stream-ok.png',
            profileId: 'char_stream',
        });
        expect(streamOkRes.status).toBe(200);

        // 2. Oversized Content-Length is rejected before consuming any body chunks
        let headerRejectReadCount = 0;
        const unreadStream = new Readable({
            read() {
                headerRejectReadCount++;
                this.push(Buffer.alloc(64 * 1024));
            },
        });
        let capturedHeaderSignal = null;
        fetchMock.mockImplementationOnce(async (_url, init) => {
            capturedHeaderSignal = init?.signal ?? null;
            return {
                ok: true,
                status: 200,
                headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(30 * 1024 * 1024) : null) },
                body: unreadStream,
            };
        });
        const headerRejectRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/huge-header.png',
            profileId: 'char_stream',
        });
        expect(headerRejectRes.status).toBe(413);
        expect((await headerRejectRes.json()).code).toBe('IMAGE_TOO_LARGE');
        expect(unreadStream.destroyed).toBe(true);
        expect(headerRejectReadCount).toBe(0);
        expect(capturedHeaderSignal?.aborted).toBe(true);

        // 3. Gzip bomb: tiny compressed payload expanding past 25 MiB aborts and destroys stream early
        const oneMiB = Buffer.alloc(1024 * 1024, 0x41);
        const compressed40MiB = zlib.gzipSync(Buffer.concat(Array.from({ length: 40 }, () => oneMiB)));
        expect(compressed40MiB.length).toBeLessThan(256 * 1024);

        const gunzipStream = zlib.createGunzip();
        const gzipSource = Readable.from(
            Array.from({ length: Math.ceil(compressed40MiB.length / 4096) }, (_, i) =>
                compressed40MiB.subarray(i * 4096, (i + 1) * 4096)),
        );
        gzipSource.pipe(gunzipStream);
        let emittedDecompressedBytes = 0;
        gunzipStream.on('data', (chunk) => {
            emittedDecompressedBytes += chunk.length;
        });

        let capturedGzipSignal = null;
        fetchMock.mockImplementationOnce(async (_url, init) => {
            capturedGzipSignal = init?.signal ?? null;
            return {
                ok: true,
                status: 200,
                headers: {
                    get: (k) => {
                        const lower = k.toLowerCase();
                        if (lower === 'content-length') return String(compressed40MiB.length);
                        if (lower === 'content-encoding') return 'gzip';
                        return 'image/png';
                    },
                },
                body: gunzipStream,
            };
        });

        const gzipBombRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/gzip-bomb.png',
            profileId: 'char_stream',
        });
        expect(gzipBombRes.status).toBe(413);
        expect((await gzipBombRes.json()).code).toBe('IMAGE_TOO_LARGE');
        expect(gunzipStream.destroyed).toBe(true);
        expect(capturedGzipSignal?.aborted).toBe(true);
        expect(emittedDecompressedBytes).toBeLessThan(32 * 1024 * 1024);

        // 4. Compact 12000x12000 PNG pixel bomb is rejected with 413 on both /fetch-image and /promote-local-image
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            body: Readable.from([pixelBombPng]),
        });
        const fetchBombRes = await postJson('/api/sd/character-sources/fetch-image', {
            imageUrl: 'https://img.example.org/pixel-bomb.png',
            profileId: 'char_bomb',
        });
        expect(fetchBombRes.status).toBe(413);
        expect((await fetchBombRes.json()).code).toBe('IMAGE_PIXEL_LIMIT_EXCEEDED');

        const promoteBombRes = await postJson('/api/sd/character-sources/promote-local-image', {
            sourcePath: '/user/images/_studio/pixel_bomb.png',
            profileId: 'char_bomb',
        });
        expect(promoteBombRes.status).toBe(413);
        expect((await promoteBombRes.json()).code).toBe('IMAGE_PIXEL_LIMIT_EXCEEDED');
    });

    test('character-sources-client bridges web source through getExtensionApi("search-tools") without cross-plugin imports', async () => {
        const { searchCharacterSources, formatCharacterSourceCandidates } = await import('../public/scripts/extensions/stable-diffusion/character-sources-client.js');
        const searchImagesSpy = jest.fn(async ({ query }) => ({
            provider: 'serper',
            query,
            results: [
                {
                    title: 'Celeste Official Art',
                    imageUrl: 'https://art.example.org/celeste.png',
                    pageUrl: 'https://art.example.org/post/1',
                    width: 1000,
                    height: 1500,
                },
            ],
        }));

        const mockCtx = {
            getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            getExtensionApi: (name) => (name === 'search-tools' ? { searchImages: searchImagesSpy } : null),
        };

        const out = await searchCharacterSources({
            context: mockCtx,
            source: 'web',
            query: 'Celeste Vance',
            work: 'Sky Chronicles',
        });
        expect(searchImagesSpy).toHaveBeenCalledWith(
            expect.objectContaining({ query: 'Celeste Vance Sky Chronicles' }),
            expect.anything(),
        );
        expect(out.candidates).toHaveLength(1);
        expect(out.formattedLines).toContain('1: [web] Celeste Official Art');
        expect(out.formattedLines).toContain('https://art.example.org/celeste.png');
        expect(formatCharacterSourceCandidates('booru', [{
            name: 'Celeste Vance',
            characterTag: 'celeste_vance',
            work: 'sky_chronicles',
        }])).toContain('character_tag=celeste_vance');
    });
});
