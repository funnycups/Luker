import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';

import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { USER_DIRECTORY_TEMPLATE } from '../../src/constants.js';
import { router as fontsRouter } from '../../src/endpoints/fonts.js';
import {
    FontDomainError,
    FontImportError,
    FontNotFoundError,
    FontValidationError,
} from '../../src/fonts/errors.js';
import {
    deleteFont,
    importRemoteFont,
    listFonts,
    renameFont,
    uploadFont,
} from '../../src/fonts/service.js';
import { getUploadMiddleware, removeUploadWhenDone } from '../../src/middleware/multerMonkeyPatch.js';
import { StorageReadOnlyError } from '../../src/storage/errors.js';
import { setReadOnly } from '../../src/storage/read-only-mode.js';
import { getCategoryById } from '../../src/sync/categories.js';
import { matchGatedRoute } from '../../src/sync/in-progress-gate.js';
import { getUserBackupTargets } from '../../src/users/backup.js';
import { QUOTA_ENFORCED_PATH_PREFIXES } from '../../src/users/config.js';
import { router as staticUserRouter } from '../../src/users/static-router.js';

const FAKE_WOFF2 = Buffer.concat([Buffer.from('wOF2', 'ascii'), Buffer.alloc(48, 0x22)]);
const FAKE_TTF = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.alloc(48, 0x33)]);

function makeMockResponse({ status = 200, headers = {}, body = Buffer.alloc(0) }) {
    const lowerHeaders = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    let destroyed = false;
    const stream = Readable.from(Buffer.isBuffer(body) ? [body] : [Buffer.from(String(body), 'utf8')]);
    const origDestroy = stream.destroy.bind(stream);
    stream.destroy = (...args) => {
        destroyed = true;
        return origDestroy(...args);
    };
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get: (name) => lowerHeaders.get(String(name).toLowerCase()) ?? null,
        },
        body: stream,
        get wasDestroyed() {
            return destroyed;
        },
    };
}

describe('Custom font library domain service, HTTP endpoints, static serving, and platform wiring', () => {
    let tmpRoot;
    let uploadsDir;
    let owner;
    let app;

    beforeEach(() => {
        setReadOnly(false);
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-fonts-test-'));
        uploadsDir = path.join(tmpRoot, '_uploads');
        fs.mkdirSync(uploadsDir, { recursive: true });
        const userRoot = path.join(tmpRoot, 'test-user');
        const fontsDir = path.join(userRoot, 'user', 'fonts');
        fs.mkdirSync(fontsDir, { recursive: true });
        owner = {
            handle: 'test-user',
            directories: {
                root: userRoot,
                fonts: fontsDir,
                themes: path.join(userRoot, 'themes'),
            },
        };

        app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = {
                profile: { handle: owner.handle },
                directories: owner.directories,
            };
            next();
        });
        app.use(getUploadMiddleware(uploadsDir));
        app.use(removeUploadWhenDone);
        app.use('/', staticUserRouter);
        app.use('/api/fonts', fontsRouter);
    });

    afterEach(() => {
        setReadOnly(false);
        if (tmpRoot && fs.existsSync(tmpRoot)) {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('registers user/fonts directory, sync category, sync gate, quota enforcement, and backup targets', () => {
        expect(USER_DIRECTORY_TEMPLATE.fonts).toBe('user/fonts');
        const cat = getCategoryById('fonts');
        expect(cat).toBeTruthy();
        expect(cat.syncDefault).toBe('on');
        expect(cat.conflictMode).toBe('file');
        expect(matchGatedRoute('/api/fonts/upload')?.categories).toEqual(['fonts']);
        expect(matchGatedRoute('/api/fonts/import-url')?.categories).toEqual(['fonts']);
        expect(matchGatedRoute('/api/fonts/rename')?.categories).toEqual(['fonts']);
        expect(matchGatedRoute('/api/fonts/delete')?.categories).toEqual(['fonts']);
        expect(QUOTA_ENFORCED_PATH_PREFIXES.includes('/api/fonts/upload')).toBe(true);
        expect(QUOTA_ENFORCED_PATH_PREFIXES.includes('/api/fonts/import-url')).toBe(true);

        const backupTargets = getUserBackupTargets(owner.directories, { presets: true });
        expect(backupTargets.directories).toContain(owner.directories.fonts);
    });

    test('uploads local fonts with magic-byte checks, serves via /user/fonts/*, renames, and deletes cleanly', async () => {
        // Reject fake font extension containing HTML bytes
        const badRes = await request(app)
            .post('/api/fonts/upload')
            .attach('avatar', Buffer.from('<html>not a font</html>'), 'evil.woff2');
        expect(badRes.status).toBe(400);

        // Reject unsupported extension (.ttc)
        const ttcRes = await request(app)
            .post('/api/fonts/upload')
            .attach('avatar', Buffer.from('ttcf\x00\x01\x00\x00'), 'collection.ttc');
        expect(ttcRes.status).toBe(400);

        // Upload valid woff2
        const uploadRes = await request(app)
            .post('/api/fonts/upload')
            .field('name', '霞鹜文楷')
            .attach('avatar', FAKE_WOFF2, 'LXGWWenKai.woff2');
        expect(uploadRes.status).toBe(201);
        const created = uploadRes.body.font;
        expect(created.valid).toBe(true);
        expect(created.name).toBe('霞鹜文楷');
        expect(created.source).toBe('local');
        expect(created.format).toBe('woff2');
        expect(created.url).toBe(`/user/fonts/${created.file}`);
        expect(created.family).toBe(`LukerFont_${created.id}`);

        // Static route serves uploaded binary with nosniff
        const staticRes = await request(app).get(created.url);
        expect(staticRes.status).toBe(200);
        expect(staticRes.headers['x-content-type-options']).toBe('nosniff');
        expect(Buffer.compare(Buffer.from(staticRes.body), FAKE_WOFF2)).toBe(0);

        // List returns uploaded font
        const listRes = await request(app).get('/api/fonts/list');
        expect(listRes.status).toBe(200);
        expect(listRes.body.fonts).toHaveLength(1);
        expect(listRes.body.fonts[0].id).toBe(created.id);

        // Rename preserves id and family
        const renameRes = await request(app)
            .post('/api/fonts/rename')
            .send({ id: created.id, name: 'LXGW WenKai Screen' });
        expect(renameRes.status).toBe(200);
        expect(renameRes.body.font.name).toBe('LXGW WenKai Screen');
        expect(renameRes.body.font.family).toBe(created.family);

        // Delete removes both manifest and binary
        const delRes = await request(app)
            .post('/api/fonts/delete')
            .send({ id: created.id });
        expect(delRes.status).toBe(200);
        expect(delRes.body).toEqual({ deleted: true, id: created.id });
        expect(fs.readdirSync(owner.directories.fonts)).toEqual([]);
    });

    test('imports remote CSS and direct font file URLs safely, enforces SSRF blocking, and destroys unread probe streams', async () => {
        // Real SSRF protection rejects loopback private IPs for both CSS and direct file URLs
        await expect(importRemoteFont(owner, { url: 'http://127.0.0.1:1/result.css' })).rejects.toBeInstanceOf(FontImportError);
        await expect(importRemoteFont(owner, { url: 'http://127.0.0.1:1/test.woff2' })).rejects.toBeInstanceOf(FontImportError);

        // Direct .woff2 URL probe uses Range header and destroys stream
        const capturedProbeRequests = [];
        const probeResp = makeMockResponse({
            status: 206,
            headers: { 'content-type': 'font/woff2' },
            body: FAKE_WOFF2,
        });
        const directResult = await importRemoteFont(
            owner,
            { url: 'https://cdn.example.com/fonts/MySerif.woff2' },
            {
                fetchImpl: async (url, init) => {
                    capturedProbeRequests.push({ url, headers: init.headers });
                    return probeResp;
                },
            },
        );
        expect(capturedProbeRequests).toHaveLength(1);
        expect(capturedProbeRequests[0].headers.Range).toBe('bytes=0-63');
        expect(probeResp.wasDestroyed).toBe(true);
        expect(directResult.fonts).toHaveLength(1);
        expect(directResult.fonts[0].source).toBe('remote-file');
        expect(directResult.fonts[0].name).toBe('MySerif');
        expect(directResult.fonts[0].faces[0].src[0]).toEqual({
            url: 'https://cdn.example.com/fonts/MySerif.woff2',
            format: 'woff2',
        });

        // Remote CSS stylesheet sanitizes @font-face only and resolves relative chunk URLs
        const cssBody = `
            body { display: none; }
            @font-face {
                font-family: "Demo Serif";
                font-weight: 400;
                src: url("./slice-0.woff2") format("woff2");
                unicode-range: U+4E00-4FFF;
            }
        `;
        const cssResult = await importRemoteFont(
            owner,
            { url: 'https://cdn.example.com/pkg/result.css' },
            {
                fetchImpl: async () => makeMockResponse({
                    status: 200,
                    headers: { 'content-type': 'text/css; charset=utf-8' },
                    body: cssBody,
                }),
            },
        );
        expect(cssResult.fonts).toHaveLength(1);
        expect(cssResult.fonts[0].source).toBe('remote-css');
        expect(cssResult.fonts[0].name).toBe('Demo Serif');
        expect(cssResult.fonts[0].faces[0].src[0].url).toBe('https://cdn.example.com/pkg/slice-0.woff2');

        // Extensionless URL returning font/ttf content-type saves as remote-file
        const extlessResp = makeMockResponse({
            status: 200,
            headers: { 'content-type': 'font/ttf' },
            body: FAKE_TTF,
        });
        const extlessResult = await importRemoteFont(
            owner,
            { url: 'https://cdn.example.com/download?id=99', name: 'Extless TTF' },
            { fetchImpl: async () => extlessResp },
        );
        expect(extlessResult.fonts[0].source).toBe('remote-file');
        expect(extlessResult.fonts[0].name).toBe('Extless TTF');
        expect(extlessResult.fonts[0].faces[0].src[0].format).toBe('truetype');
    });

    test('surfaces corrupt manifests and missing local binaries as valid:false entries and allows deleteFont cleanup by safe ID', async () => {
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // Corrupt JSON manifest
            fs.writeFileSync(path.join(owner.directories.fonts, 'f_deadbeef0001.json'), '{not valid json');

            // Local manifest referencing missing binary
            fs.writeFileSync(path.join(owner.directories.fonts, 'f_deadbeef0002.json'), JSON.stringify({
                version: 1,
                id: 'f_deadbeef0002',
                name: 'Missing Binary Font',
                family: 'LukerFont_f_deadbeef0002',
                source: 'local',
                file: 'f_deadbeef0002.woff2',
                format: 'woff2',
                sizeBytes: 128,
                createdAt: 1000,
            }));

            const entries = await listFonts(owner);
            expect(entries).toHaveLength(2);
            const corrupt = entries.find(e => e.id === 'f_deadbeef0001');
            const missingBin = entries.find(e => e.id === 'f_deadbeef0002');
            expect(corrupt.valid).toBe(false);
            expect(corrupt.error).toMatch(/corrupt|parse|JSON/i);
            expect(missingBin.valid).toBe(false);
            expect(missingBin.error).toContain('f_deadbeef0002.woff2');

            // Rename rejects broken entry
            await expect(renameFont(owner, 'f_deadbeef0001', 'New Name')).rejects.toBeInstanceOf(FontValidationError);

            // Delete cleans up corrupt entry without parsing JSON
            await expect(deleteFont(owner, 'f_deadbeef0001')).resolves.toEqual({ deleted: true, id: 'f_deadbeef0001' });
            await expect(deleteFont(owner, 'f_deadbeef0002')).resolves.toEqual({ deleted: true, id: 'f_deadbeef0002' });
            await expect(deleteFont(owner, 'f_deadbeef0002')).rejects.toBeInstanceOf(FontNotFoundError);
            expect(await listFonts(owner)).toEqual([]);
        } finally {
            errorSpy.mockRestore();
        }
    });

    test('enforces read-only storage mode across all font write operations', async () => {
        const tmpFile = path.join(uploadsDir, 'ro-upload.woff2');
        fs.writeFileSync(tmpFile, FAKE_WOFF2);
        const created = await uploadFont(owner, { filePath: tmpFile, originalName: 'RoFont.woff2' });
        expect(created.valid).toBe(true);

        setReadOnly(true);
        await expect(renameFont(owner, created.id, 'Blocked')).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(deleteFont(owner, created.id)).rejects.toBeInstanceOf(StorageReadOnlyError);
        await expect(importRemoteFont(owner, { url: 'https://cdn.example.com/a.woff2' })).rejects.toBeInstanceOf(StorageReadOnlyError);
        expect(new FontValidationError('x')).toBeInstanceOf(FontDomainError);
    });
});
