// SPDX-License-Identifier: AGPL-3.0-or-later

import { afterEach, describe, expect, test } from '@jest/globals';

import * as assetUrlMod from '../../public/scripts/util/asset-url.js';
import * as libAssetUrlMod from '../../public/scripts/lib/asset-url.js';

const originalDocument = globalThis.document;

afterEach(() => {
    delete globalThis.__LUKER_ASSET_BASE__;
    if (originalDocument === undefined) {
        delete globalThis.document;
    } else {
        globalThis.document = originalDocument;
    }
});

describe('asset-url helper', () => {
    test('util/asset-url.js re-exports the platform leaf module lib/asset-url.js', () => {
        expect(assetUrlMod.resolvePublicAssetUrl).toBe(libAssetUrlMod.resolvePublicAssetUrl);
        expect(assetUrlMod.isBuiltInImmutablePath).toBe(libAssetUrlMod.isBuiltInImmutablePath);
    });

    test('resolvePublicAssetUrl prefixes built-in paths only when __LUKER_ASSET_BASE__ is set', () => {
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('./scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('/scripts/workers/object-patch-worker.js'))
            .toBe('/scripts/workers/object-patch-worker.js');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456';
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/_v/abc123def456/scripts/workers/object-patch-worker.js');
        expect(assetUrlMod.resolvePublicAssetUrl('/scripts/lens-shared/tokens.css?v=1#top'))
            .toBe('/_v/abc123def456/scripts/lens-shared/tokens.css?v=1#top');
        expect(assetUrlMod.resolvePublicAssetUrl('/_v/abc123def456/scripts/lens-shared/tokens.css'))
            .toBe('/_v/abc123def456/scripts/lens-shared/tokens.css');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456/';
        expect(assetUrlMod.resolvePublicAssetUrl('locales/lang.json'))
            .toBe('/_v/abc123def456/locales/lang.json');
    });

    test('resolvePublicAssetUrl honors document baseURI subpath when __LUKER_ASSET_BASE__ is unset', () => {
        globalThis.document = { baseURI: 'http://localhost/luker/' };

        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/luker/scripts/workers/object-patch-worker.js');

        globalThis.__LUKER_ASSET_BASE__ = '/_v/abc123def456';
        expect(assetUrlMod.resolvePublicAssetUrl('scripts/workers/object-patch-worker.js'))
            .toBe('/_v/abc123def456/scripts/workers/object-patch-worker.js');
    });

    test('resolvePublicAssetUrl handles opaque document.baseURI values without throwing', () => {
        for (const opaqueBase of ['about:blank', 'about:srcdoc', 'data:text/html,hi']) {
            globalThis.document = { baseURI: opaqueBase };
            expect(assetUrlMod.resolvePublicAssetUrl('scripts/foo.css')).toBe('/scripts/foo.css');
        }
    });

    test('isBuiltInImmutablePath and resolvePublicAssetUrl never prefix third-party extensions, user.css, or external URLs', () => {
        globalThis.__LUKER_ASSET_BASE__ = '/_v/deadbeef0123';

        const excluded = [
            'scripts/extensions/third-party/my-ext/settings.html',
            '/scripts/extensions/third-party/my-ext/settings.html',
            'scripts/extensions/quick-reply/../third-party/my-ext/settings.html',
            '/scripts/extensions/third-party',
            '/scripts/extensions/Third-Party/my-ext/style.css',
            '/scripts/extensions/%74hird-party/my-ext/index.js',
            'css/user.css',
            '/css/user.css',
            '/css/user.css?rev=1',
            '/css/./user.css',
            '/css/%75ser.css',
            '/api/settings/get',
            '/user/images/avatar.png',
        ];
        for (const p of excluded) {
            expect(assetUrlMod.isBuiltInImmutablePath(p)).toBe(false);
            expect(assetUrlMod.resolvePublicAssetUrl(p).startsWith('/_v/')).toBe(false);
        }

        expect(assetUrlMod.resolvePublicAssetUrl('https://cdn.example.com/scripts/a.js'))
            .toBe('https://cdn.example.com/scripts/a.js');
        expect(assetUrlMod.resolvePublicAssetUrl('//cdn.example.com/css/a.css'))
            .toBe('//cdn.example.com/css/a.css');
        expect(assetUrlMod.isBuiltInImmutablePath('https://cdn.example.com/scripts/a.js')).toBe(false);
        expect(assetUrlMod.isBuiltInImmutablePath('')).toBe(false);

        const included = [
            '/scripts/templates/wandButton.html',
            'scripts/extensions/quick-reply/html/settings.html',
            'scripts/extensions/stable-diffusion/comfyWorkflowEditor.html',
            '/scripts/extensions/third-party-helper/index.js',
            '/locales/lang.json',
            '/css/whats-new.css',
            '/css/user-settings.css',
            '/webfonts/fa-solid-900.woff2',
            '/lib/purify.min.js',
            '/img/ai4.png',
        ];
        for (const p of included) {
            expect(assetUrlMod.isBuiltInImmutablePath(p)).toBe(true);
        }
    });
});
