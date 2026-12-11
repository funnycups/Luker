import { afterEach, describe, expect, jest, test } from '@jest/globals';
import http from 'node:http';
import express from 'express';
import request from 'supertest';

import {
    checkForUpdates,
    fetchLatestApkReleaseInfo,
    getGitHubRepository,
    isLiteApkAsset,
    resolveUpdateAction,
    selectApkAsset,
} from '../src/updater.js';
import { router as usersAdminRouter } from '../src/endpoints/users-admin.js';
import { detectUpdateClient } from '../public/scripts/update-center.js';

function startHttpStub(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        requests.push({ method: req.method, path: url.pathname, search: url.search });
        handler(req, res, url);
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            resolve({
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                requests,
                stop() {
                    return new Promise((stopResolve, stopReject) => {
                        if (!server.listening) {
                            stopResolve();
                            return;
                        }
                        server.close(error => (error ? stopReject(error) : stopResolve()));
                    });
                },
            });
        });
    });
}

function jsonResponse(response, status, body) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
}

function createAdminApp() {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.user = { profile: { handle: 'admin', admin: true } };
        next();
    });
    app.use('/api/users', usersAdminRouter);
    return app;
}

describe('Android LukerLite updater variant matching', () => {
    const activeStubs = [];

    afterEach(async () => {
        jest.restoreAllMocks();
        delete process.env.LUKER_GITHUB_API_BASE;
        while (activeStubs.length > 0) {
            await activeStubs.pop().stop();
        }
    });

    test('isLiteApkAsset isolates Lite APK filenames on token boundaries', () => {
        expect(isLiteApkAsset('Luker-2.10.0-android-lite.apk')).toBe(true);
        expect(isLiteApkAsset('Luker-2.10.0-android-lite-debug.apk')).toBe(true);
        expect(isLiteApkAsset('app-lite-release.apk')).toBe(true);
        expect(isLiteApkAsset('lite.apk')).toBe(true);

        expect(isLiteApkAsset('app-universal-release.apk')).toBe(false);
        expect(isLiteApkAsset('app-arm64-v8a-release.apk')).toBe(false);
        expect(isLiteApkAsset('app-sqlite-release.apk')).toBe(false);
        expect(isLiteApkAsset('app-elites-universal-release.apk')).toBe(false);
    });

    test('selectApkAsset isolates Full and Lite APK pools even when Lite appears first', () => {
        const mixedAssets = [
            { name: 'Luker-2.10.0-android-lite.apk', url: 'https://example.invalid/lite.apk', size: 12 },
            { name: 'app-universal-release.apk', url: 'https://example.invalid/universal.apk', size: 200 },
            { name: 'app-arm64-v8a-release.apk', url: 'https://example.invalid/arm64.apk', size: 100 },
        ];

        expect(selectApkAsset(mixedAssets, ['arm64-v8a'])?.name).toBe('app-arm64-v8a-release.apk');
        expect(selectApkAsset(mixedAssets, ['arm64-v8a'], { flavor: 'full' })?.name).toBe('app-arm64-v8a-release.apk');
        expect(selectApkAsset(mixedAssets, ['x86'], { flavor: 'full' })?.name).toBe('app-universal-release.apk');
        expect(selectApkAsset(mixedAssets, [], { flavor: 'full' })?.name).toBe('app-universal-release.apk');

        expect(selectApkAsset(mixedAssets, ['arm64-v8a'], { flavor: 'lite' })?.name).toBe('Luker-2.10.0-android-lite.apk');
        expect(selectApkAsset(mixedAssets, [], { flavor: 'lite' })?.name).toBe('Luker-2.10.0-android-lite.apk');

        const onlyLite = [mixedAssets[0]];
        expect(selectApkAsset(onlyLite, ['arm64-v8a'], { flavor: 'full' })).toBeNull();
        expect(selectApkAsset(onlyLite, [], { flavor: 'full' })).toBeNull();

        const onlyFull = mixedAssets.slice(1);
        expect(selectApkAsset(onlyFull, ['arm64-v8a'], { flavor: 'lite' })).toBeNull();
        expect(selectApkAsset(onlyFull, [], { flavor: 'lite' })).toBeNull();
    });

    test('selectApkAsset supports ABI-specific Lite builds and falls back to universal Lite', () => {
        const multiLiteAssets = [
            { name: 'app-arm64-v8a-release.apk', url: 'https://example.invalid/full-arm64.apk', size: 100 },
            { name: 'Luker-2.10.0-android-lite.apk', url: 'https://example.invalid/lite-universal.apk', size: 12 },
            { name: 'Luker-2.10.0-android-arm64-v8a-lite.apk', url: 'https://example.invalid/lite-arm64.apk', size: 10 },
        ];

        expect(selectApkAsset(multiLiteAssets, ['arm64-v8a'], { flavor: 'lite' })?.name)
            .toBe('Luker-2.10.0-android-arm64-v8a-lite.apk');
        expect(selectApkAsset(multiLiteAssets, ['x86_64'], { flavor: 'lite' })?.name)
            .toBe('Luker-2.10.0-android-lite.apk');
    });

    test('fetchLatestApkReleaseInfo and POST /api/users/update/apk-latest respect flavor and reject invalid flavor', async () => {
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname.endsWith('/releases/latest')) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.10.0',
                    name: 'Luker v2.10.0',
                    html_url: 'https://example.invalid/releases/tag/v2.10.0',
                    published_at: '2026-12-10T00:00:00Z',
                    assets: [
                        { name: 'Luker-2.10.0-android-lite.apk', browser_download_url: 'https://example.invalid/lite.apk', size: 12 },
                        { name: 'app-universal-release.apk', browser_download_url: 'https://example.invalid/universal.apk', size: 200 },
                        { name: 'app-arm64-v8a-release.apk', browser_download_url: 'https://example.invalid/arm64.apk', size: 100 },
                    ],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);
        process.env.LUKER_GITHUB_API_BASE = stub.baseUrl;

        const fullInfo = await fetchLatestApkReleaseInfo({ abis: ['arm64-v8a'], flavor: 'full' });
        expect(fullInfo.apk.name).toBe('app-arm64-v8a-release.apk');

        const liteInfo = await fetchLatestApkReleaseInfo({ abis: ['arm64-v8a'], flavor: 'lite' });
        expect(liteInfo.apk.name).toBe('Luker-2.10.0-android-lite.apk');

        const adminApp = createAdminApp();
        const defaultRes = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'release', abis: ['arm64-v8a'] });
        expect(defaultRes.status).toBe(200);
        expect(defaultRes.body.apk.name).toBe('app-arm64-v8a-release.apk');

        const liteRes = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'release', abis: ['arm64-v8a'], flavor: 'lite' });
        expect(liteRes.status).toBe(200);
        expect(liteRes.body.apk.name).toBe('Luker-2.10.0-android-lite.apk');

        const invalidRes = await request(adminApp)
            .post('/api/users/update/apk-latest')
            .send({ ring: 'release', abis: ['arm64-v8a'], flavor: 'ultra' });
        expect(invalidRes.status).toBe(400);
    });

    test('detectUpdateClient reads LukerAndroid.getEndpoint() into android.flavor while keeping remote server routing intact', async () => {
        const liteClient = detectUpdateClient({
            LukerAndroid: {
                getSupportedAbis: () => JSON.stringify(['arm64-v8a']),
                getEndpoint: () => JSON.stringify({
                    baseUrl: 'https://remote.example.com',
                    usesLocalRuntime: false,
                    isLiteBuild: true,
                }),
            },
            location: { hostname: 'remote.example.com' },
        });
        expect(liteClient).toEqual({
            shell: 'android',
            isLocalBackend: false,
            android: {
                abis: ['arm64-v8a'],
                flavor: 'lite',
            },
        });

        const fullClient = detectUpdateClient({
            LukerAndroid: {
                getSupportedAbis: () => JSON.stringify(['arm64-v8a']),
                getEndpoint: () => JSON.stringify({
                    baseUrl: 'http://127.0.0.1:8000',
                    usesLocalRuntime: true,
                    isLiteBuild: false,
                }),
            },
            location: { hostname: '127.0.0.1' },
        });
        expect(fullClient).toEqual({
            shell: 'android',
            isLocalBackend: true,
            android: {
                abis: ['arm64-v8a'],
                flavor: 'full',
            },
        });

        const legacyClient = detectUpdateClient({
            LukerAndroid: {
                getSupportedAbis: () => JSON.stringify(['arm64-v8a']),
            },
            location: { hostname: '127.0.0.1' },
        });
        expect(legacyClient).toEqual({
            shell: 'android',
            isLocalBackend: true,
            android: {
                abis: ['arm64-v8a'],
                flavor: 'full',
            },
        });

        const repository = getGitHubRepository();
        const stub = await startHttpStub((_req, res, url) => {
            if (url.pathname === `/repos/${repository.owner}/${repository.repo}/releases/latest`) {
                jsonResponse(res, 200, {
                    tag_name: 'v2.10.0',
                    name: 'Luker v2.10.0',
                    html_url: 'https://example.invalid/releases/tag/v2.10.0',
                    published_at: '2026-12-10T00:00:00Z',
                    body: 'Release notes',
                    assets: [
                        { name: 'Luker-2.10.0-android-lite.apk', browser_download_url: 'https://example.invalid/lite.apk', size: 12 },
                        { name: 'app-arm64-v8a-release.apk', browser_download_url: 'https://example.invalid/arm64.apk', size: 100 },
                    ],
                });
                return;
            }
            jsonResponse(res, 404, { message: 'Not Found' });
        });
        activeStubs.push(stub);

        // Remote Android Lite keeps managing the remote backend rather than returning android-install.
        const remoteServerCheck = await checkForUpdates({
            ring: 'release',
            updateCheckDisabled: false,
            client: liteClient,
            versionInfo: {
                lukerVersion: '2.9.0',
                packageName: '@funnycups/luker',
                gitRevision: 'aaaaaaaaa',
                gitBranch: 'release',
                gitTag: null,
                defaultBranch: 'release',
                isGitRepo: true,
                gitManageable: true,
                deploymentKind: 'git',
                isDocker: false,
                isNpmPackage: false,
            },
            apiBase: stub.baseUrl,
        });
        expect(remoteServerCheck.action.kind).toBe('self-update-git');

        // Explicit local android-lite resolution selects the Lite APK rather than Full APK.
        const liteApkAction = resolveUpdateAction({
            status: 'update_available',
            ring: 'release',
            client: { shell: 'android', isLocalBackend: true, android: { abis: ['arm64-v8a'], flavor: 'lite' } },
            current: { deploymentKind: 'packaged', gitManageable: false },
            target: { tagName: 'v2.10.0', htmlUrl: 'https://example.invalid/releases/tag/v2.10.0' },
            releaseAssets: [
                { name: 'app-arm64-v8a-release.apk', url: 'https://example.invalid/arm64.apk', size: 100 },
                { name: 'Luker-2.10.0-android-lite.apk', url: 'https://example.invalid/lite.apk', size: 12 },
            ],
            repository,
        });
        expect(liteApkAction).toEqual({
            kind: 'android-install',
            url: 'https://example.invalid/releases/tag/v2.10.0',
            asset: { name: 'Luker-2.10.0-android-lite.apk', url: 'https://example.invalid/lite.apk', size: 12 },
        });
    });
});
