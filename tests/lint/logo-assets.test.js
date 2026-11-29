import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from '@jest/globals';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

function decodePngBuffer(buf, label) {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (!buf.subarray(0, 8).equals(sig)) {
        throw new Error(`${label}: not a valid PNG`);
    }

    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks = [];

    let offset = 8;
    while (offset < buf.length) {
        const length = buf.readUInt32BE(offset);
        const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
        const data = buf.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
        } else if (type === 'IDAT') {
            idatChunks.push(data);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }

    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`${label}: expected 8-bit RGB(2) or RGBA(6) PNG, got bitDepth=${bitDepth} colorType=${colorType}`);
    }

    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const recon = Buffer.alloc(height * stride);

    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const srcRow = y * (stride + 1) + 1;
        const dstRow = y * stride;
        const prevRow = (y - 1) * stride;
        for (let x = 0; x < stride; x++) {
            const filt = raw[srcRow + x];
            const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
            const b = y > 0 ? recon[prevRow + x] : 0;
            const c = (x >= bpp && y > 0) ? recon[prevRow + x - bpp] : 0;
            let val;
            if (filter === 0) val = filt;
            else if (filter === 1) val = (filt + a) & 0xff;
            else if (filter === 2) val = (filt + b) & 0xff;
            else if (filter === 3) val = (filt + ((a + b) >> 1)) & 0xff;
            else if (filter === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
            else throw new Error(`${label}: unsupported PNG filter ${filter}`);
            recon[dstRow + x] = val;
        }
    }

    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += bpp, d += 4) {
        rgba[d] = recon[s];
        rgba[d + 1] = recon[s + 1];
        rgba[d + 2] = recon[s + 2];
        rgba[d + 3] = bpp === 4 ? recon[s + 3] : 255;
    }

    return { width, height, colorType, hasAlphaChannel: colorType === 6, rgba };
}

/**
 * Decodes an 8-bit non-interlaced RGB (colorType 2) or RGBA (colorType 6) PNG
 * into `{ width, height, colorType, hasAlphaChannel, rgba }`.
 * @param {string} relPath
 */
function decodePng(relPath) {
    const fullPath = path.join(REPO_ROOT, relPath);
    return decodePngBuffer(fs.readFileSync(fullPath), relPath);
}

function pixelAt(img, x, y) {
    const idx = (y * img.width + x) * 4;
    return {
        r: img.rgba[idx],
        g: img.rgba[idx + 1],
        b: img.rgba[idx + 2],
        a: img.rgba[idx + 3],
    };
}

function summarizePixels(img) {
    const total = img.width * img.height;
    let transparent = 0;
    let semiTransparent = 0;
    let brightOpaque = 0;
    let darkOpaque = 0;
    for (let i = 0; i < img.rgba.length; i += 4) {
        const r = img.rgba[i];
        const g = img.rgba[i + 1];
        const b = img.rgba[i + 2];
        const a = img.rgba[i + 3];
        if (a < 10) {
            transparent++;
        } else {
            if (a < 255) semiTransparent++;
            if (r >= 225 && g >= 225 && b >= 225 && a >= 240) brightOpaque++;
            if (r <= 35 && g <= 35 && b <= 35 && a >= 240) darkOpaque++;
        }
    }
    return {
        total,
        transparent,
        semiTransparent,
        brightRatio: brightOpaque / total,
        darkRatio: darkOpaque / total,
    };
}

function parseIcoEntries(relPath) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, relPath));
    expect(buf.readUInt16LE(0)).toBe(0);
    expect(buf.readUInt16LE(2)).toBe(1);
    const count = buf.readUInt16LE(4);
    const entries = [];
    for (let i = 0; i < count; i++) {
        const entry = 6 + i * 16;
        const width = buf[entry] === 0 ? 256 : buf[entry];
        const height = buf[entry + 1] === 0 ? 256 : buf[entry + 1];
        const bytesInRes = buf.readUInt32LE(entry + 8);
        const imageOffset = buf.readUInt32LE(entry + 12);
        entries.push({ width, height, payload: buf.subarray(imageOffset, imageOffset + bytesInRes) });
    }
    return entries;
}

describe('cross-platform adaptive Luker logo assets', () => {
    test('preserves the canonical 1024x1024 master silhouette mask', () => {
        const mask = decodePng('scripts/assets/luker-logo-mask.png');
        expect({ width: mask.width, height: mask.height }).toEqual({ width: 1024, height: 1024 });
    });

    test('ships crisp dark and light 512x512 web logos with solid opaque interiors', () => {
        const defaultLogoBuf = fs.readFileSync(path.join(REPO_ROOT, 'public/img/logo.png'));
        const darkBuf = fs.readFileSync(path.join(REPO_ROOT, 'public/img/logo-dark.png'));
        expect(defaultLogoBuf.equals(darkBuf)).toBe(true);

        const darkImg = decodePng('public/img/logo-dark.png');
        const lightImg = decodePng('public/img/logo-light.png');
        expect({ width: darkImg.width, height: darkImg.height }).toEqual({ width: 512, height: 512 });
        expect({ width: lightImg.width, height: lightImg.height }).toEqual({ width: 512, height: 512 });

        // Transparent corners outside the circle
        expect(pixelAt(darkImg, 0, 0).a).toBe(0);
        expect(pixelAt(lightImg, 0, 0).a).toBe(0);

        // Opaque silhouette center: dark silhouette in dark variant, bright silhouette in light variant
        const darkCenter = pixelAt(darkImg, 256, 256);
        const lightCenter = pixelAt(lightImg, 256, 256);
        expect(darkCenter.a).toBe(255);
        expect(darkCenter.r).toBeLessThanOrEqual(20);
        expect(lightCenter.a).toBe(255);
        expect(lightCenter.r).toBeGreaterThanOrEqual(235);

        // Opaque left circular ring: bright ring in dark variant, dark ring in light variant
        const darkRing = pixelAt(darkImg, 64, 256);
        const lightRing = pixelAt(lightImg, 64, 256);
        expect(darkRing.a).toBe(255);
        expect(darkRing.r).toBeGreaterThanOrEqual(235);
        expect(lightRing.a).toBe(255);
        expect(lightRing.r).toBeLessThanOrEqual(20);

        // Both variants carry substantial opaque bright and dark areas (no transparent-cutout regression)
        const darkStats = summarizePixels(darkImg);
        const lightStats = summarizePixels(lightImg);
        expect(darkStats.brightRatio).toBeGreaterThanOrEqual(0.2);
        expect(darkStats.darkRatio).toBeGreaterThanOrEqual(0.2);
        expect(lightStats.brightRatio).toBeGreaterThanOrEqual(0.2);
        expect(lightStats.darkRatio).toBeGreaterThanOrEqual(0.2);
    });

    test('ships prefers-color-scheme adaptive SVGs for favicon and img/logo.svg', () => {
        for (const relPath of ['public/favicon.svg', 'public/img/logo.svg']) {
            const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
            expect(content).toContain('<svg');
            expect(content).toContain('viewBox="0 0 1024 1024"');
            expect(content).toContain('@media (prefers-color-scheme: dark)');
            expect(content).toContain('<circle');
            expect(content).toContain('<path');
            expect(Buffer.byteLength(content, 'utf8')).toBeLessThan(25_000);
        }
    });

    test('ships identical multi-resolution fallback ICOs with dark-safe bright ring and solid center', () => {
        const favBuf = fs.readFileSync(path.join(REPO_ROOT, 'public/favicon.ico'));
        const stBuf = fs.readFileSync(path.join(REPO_ROOT, 'public/st.ico'));
        const launcherBuf = fs.readFileSync(path.join(REPO_ROOT, 'public/st-launcher.ico'));
        expect(favBuf.equals(stBuf)).toBe(true);
        expect(favBuf.equals(launcherBuf)).toBe(true);

        const entries = parseIcoEntries('public/favicon.ico');
        const sizes = entries.map(e => [e.width, e.height]);
        expect(sizes.length).toBeGreaterThanOrEqual(4);
        expect(sizes).toEqual(expect.arrayContaining([[16, 16], [32, 32], [48, 48], [256, 256]]));

        const largest = entries.find(e => e.width === 256 && e.height === 256);
        const png = decodePngBuffer(largest.payload, 'public/favicon.ico[256x256]');
        expect(pixelAt(png, 128, 128).a).toBe(255);
        expect(summarizePixels(png).brightRatio).toBeGreaterThanOrEqual(0.2);
    });

    test('ships fully opaque dark-plate PWA apple-touch-icons at every declared size', () => {
        for (const size of [57, 72, 114, 144, 192, 512]) {
            const img = decodePng(`public/img/apple-icon-${size}x${size}.png`);
            expect({ width: img.width, height: img.height }).toEqual({ width: size, height: size });
            expect(img.hasAlphaChannel).toBe(false);
            const corner = pixelAt(img, 0, 0);
            expect(Math.max(corner.r, corner.g, corner.b)).toBeLessThanOrEqual(45);
            const stats = summarizePixels(img);
            expect(stats.brightRatio).toBeGreaterThanOrEqual(0.15);
            expect(stats.darkRatio).toBeGreaterThanOrEqual(0.35);
        }
    });

    test('ships Light, Dark (transparent backdrop with solid emblem), and Tinted 1024x1024 iOS icons', () => {
        const light = decodePng('ios-app/Luker/Assets.xcassets/AppIcon.appiconset/AppIcon.png');
        expect({ width: light.width, height: light.height }).toEqual({ width: 1024, height: 1024 });
        expect(light.hasAlphaChannel).toBe(false);
        expect(pixelAt(light, 0, 0).r).toBeGreaterThanOrEqual(240);
        expect(summarizePixels(light).darkRatio).toBeGreaterThanOrEqual(0.15);

        const tinted = decodePng('ios-app/Luker/Assets.xcassets/AppIcon.appiconset/AppIcon-Tinted.png');
        expect({ width: tinted.width, height: tinted.height }).toEqual({ width: 1024, height: 1024 });
        expect(tinted.hasAlphaChannel).toBe(false);
        expect(pixelAt(tinted, 0, 0).r).toBeLessThanOrEqual(15);
        expect(summarizePixels(tinted).brightRatio).toBeGreaterThanOrEqual(0.15);

        const dark = decodePng('ios-app/Luker/Assets.xcassets/AppIcon.appiconset/AppIcon-Dark.png');
        expect({ width: dark.width, height: dark.height }).toEqual({ width: 1024, height: 1024 });
        expect(pixelAt(dark, 0, 0).a).toBe(0);
        expect(pixelAt(dark, 1023, 0).a).toBe(0);
        expect(pixelAt(dark, 0, 1023).a).toBe(0);
        expect(pixelAt(dark, 1023, 1023).a).toBe(0);

        const darkCenter = pixelAt(dark, 512, 512);
        expect(darkCenter.a).toBe(255);
        expect(darkCenter.r).toBeLessThanOrEqual(20);
        const darkRing = pixelAt(dark, 172, 512);
        expect(darkRing.a).toBe(255);
        expect(darkRing.r).toBeGreaterThanOrEqual(235);

        // Zero interior transparent holes inside the centered 80% circle (radius 390 < 409)
        let interiorHoles = 0;
        for (let y = 512 - 390; y <= 512 + 390; y += 2) {
            for (let x = 512 - 390; x <= 512 + 390; x += 2) {
                const dx = x - 512;
                const dy = y - 512;
                if (dx * dx + dy * dy <= 390 * 390 && pixelAt(dark, x, y).a < 250) {
                    interiorHoles++;
                }
            }
        }
        expect(interiorHoles).toBe(0);
    });

    test('ships dark-friendly desktop build icon and light/dark Windows tray icons', () => {
        const buildIcon = decodePng('desktop-app/build/icon.png');
        expect({ width: buildIcon.width, height: buildIcon.height }).toEqual({ width: 512, height: 512 });
        expect(pixelAt(buildIcon, 0, 0).a).toBe(0);
        expect(pixelAt(buildIcon, 256, 256).a).toBe(255);
        const buildStats = summarizePixels(buildIcon);
        expect(buildStats.brightRatio).toBeGreaterThanOrEqual(0.2);
        expect(buildStats.darkRatio).toBeGreaterThanOrEqual(0.2);

        const trayLight = decodePng('desktop-app/tray-icon.png');
        const trayDark = decodePng('desktop-app/tray-icon-dark.png');
        expect({ width: trayLight.width, height: trayLight.height }).toEqual({ width: 64, height: 64 });
        expect({ width: trayDark.width, height: trayDark.height }).toEqual({ width: 64, height: 64 });
        expect(pixelAt(trayLight, 32, 32).r).toBeGreaterThanOrEqual(220);
        expect(pixelAt(trayLight, 8, 32).r).toBeLessThanOrEqual(35);
        expect(pixelAt(trayDark, 32, 32).r).toBeLessThanOrEqual(35);
        expect(pixelAt(trayDark, 8, 32).r).toBeGreaterThanOrEqual(220);
    });

    test('ships Android 432x432 safe-zone adaptive foreground, monochrome, and 512x512 fallback bitmaps', () => {
        const fg = decodePng('android-app/app/src/main/res/drawable-nodpi/luker_logo_foreground.png');
        const mono = decodePng('android-app/app/src/main/res/drawable-nodpi/luker_logo_monochrome.png');
        const fallback = decodePng('android-app/app/src/main/res/drawable-nodpi/luker_logo.png');

        expect({ width: fg.width, height: fg.height }).toEqual({ width: 432, height: 432 });
        expect({ width: mono.width, height: mono.height }).toEqual({ width: 432, height: 432 });
        expect({ width: fallback.width, height: fallback.height }).toEqual({ width: 512, height: 512 });

        // Safe-zone check: zero non-transparent pixels outside 66dp circle (radius 132px from 216,216)
        const countOutsideSafeZone = (img) => {
            let outside = 0;
            for (let y = 0; y < img.height; y++) {
                for (let x = 0; x < img.width; x++) {
                    const dx = x - 215.5;
                    const dy = y - 215.5;
                    if (dx * dx + dy * dy > 132 * 132 && pixelAt(img, x, y).a > 10) {
                        outside++;
                    }
                }
            }
            return outside;
        };
        expect(countOutsideSafeZone(fg)).toBe(0);
        expect(countOutsideSafeZone(mono)).toBe(0);

        // Foreground has solid dark silhouette center & solid bright ring
        const fgCenter = pixelAt(fg, 216, 216);
        const fgRing = pixelAt(fg, 132, 216);
        expect(fgCenter.a).toBe(255);
        expect(fgCenter.r).toBeLessThanOrEqual(20);
        expect(fgRing.a).toBe(255);
        expect(fgRing.r).toBeGreaterThanOrEqual(235);

        // Monochrome is alpha-cutout mask: transparent center, opaque ring
        expect(pixelAt(mono, 216, 216).a).toBe(0);
        expect(pixelAt(mono, 142, 216).a).toBeGreaterThanOrEqual(240);

        // Legacy fallback bitmap stays opaque and dark-friendly
        expect(pixelAt(fallback, 256, 256).a).toBe(255);
        expect(summarizePixels(fallback).brightRatio).toBeGreaterThanOrEqual(0.2);
    });

    test('ships opaque dark-plate HarmonyOS app icon and transparent-corner dark start window icon', () => {
        const appIcon = decodePng('harmony-app/entry/src/main/resources/base/media/app_icon.png');
        expect({ width: appIcon.width, height: appIcon.height }).toEqual({ width: 512, height: 512 });
        expect(appIcon.hasAlphaChannel).toBe(false);
        const corner = pixelAt(appIcon, 0, 0);
        expect(Math.max(corner.r, corner.g, corner.b)).toBeLessThanOrEqual(45);
        expect(summarizePixels(appIcon).brightRatio).toBeGreaterThanOrEqual(0.15);

        const splash = decodePng('harmony-app/entry/src/main/resources/base/media/start_window_icon.png');
        expect({ width: splash.width, height: splash.height }).toEqual({ width: 512, height: 512 });
        expect(pixelAt(splash, 0, 0).a).toBe(0);
        expect(pixelAt(splash, 256, 256).a).toBe(255);
        expect(pixelAt(splash, 256, 256).r).toBeLessThanOrEqual(20);
        expect(pixelAt(splash, 64, 256).r).toBeGreaterThanOrEqual(235);
    });

    test('wires iOS Light, Dark, and Tinted app icon appearances in Contents.json', () => {
        const contentsPath = path.join(REPO_ROOT, 'ios-app/Luker/Assets.xcassets/AppIcon.appiconset/Contents.json');
        const catalog = JSON.parse(fs.readFileSync(contentsPath, 'utf8'));
        expect(catalog.images).toHaveLength(3);

        const light = catalog.images.find(img => img.filename === 'AppIcon.png');
        const dark = catalog.images.find(img => img.filename === 'AppIcon-Dark.png');
        const tinted = catalog.images.find(img => img.filename === 'AppIcon-Tinted.png');

        expect(light).toMatchObject({ idiom: 'universal', platform: 'ios', size: '1024x1024' });
        expect(light.appearances).toBeUndefined();
        expect(dark).toMatchObject({
            idiom: 'universal',
            platform: 'ios',
            size: '1024x1024',
            appearances: [{ appearance: 'luminosity', value: 'dark' }],
        });
        expect(tinted).toMatchObject({
            idiom: 'universal',
            platform: 'ios',
            size: '1024x1024',
            appearances: [{ appearance: 'luminosity', value: 'tinted' }],
        });
    });

    test('wires Android Adaptive Icon with dark background, safe-zone foreground, and monochrome layer', () => {
        const manifest = fs.readFileSync(path.join(REPO_ROOT, 'android-app/app/src/main/AndroidManifest.xml'), 'utf8');
        expect(manifest).toContain('android:icon="@mipmap/ic_launcher"');
        expect(manifest).toContain('android:roundIcon="@mipmap/ic_launcher_round"');

        const bg = fs.readFileSync(path.join(REPO_ROOT, 'android-app/app/src/main/res/drawable/ic_launcher_background.xml'), 'utf8');
        expect(bg).toContain('#15171A');

        const fg = fs.readFileSync(path.join(REPO_ROOT, 'android-app/app/src/main/res/drawable/ic_launcher_foreground.xml'), 'utf8');
        expect(fg).toContain('@drawable/luker_logo_foreground');
        expect(fg).not.toContain('<inset');
        expect(fg).not.toContain('android:gravity="center"');

        const mono = fs.readFileSync(path.join(REPO_ROOT, 'android-app/app/src/main/res/drawable/ic_launcher_monochrome.xml'), 'utf8');
        expect(mono).toContain('@drawable/luker_logo_monochrome');
        expect(mono).not.toContain('<inset');
        expect(mono).not.toContain('android:gravity="center"');

        for (const mipmap of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
            const xml = fs.readFileSync(path.join(REPO_ROOT, 'android-app/app/src/main/res/mipmap-anydpi-v26', mipmap), 'utf8');
            expect(xml).toContain('<background android:drawable="@drawable/ic_launcher_background" />');
            expect(xml).toContain('<foreground android:drawable="@drawable/ic_launcher_foreground" />');
            expect(xml).toContain('<monochrome android:drawable="@drawable/ic_launcher_monochrome" />');
        }

        // Standard launchers ignore drawable-night for launcher icons; no dead night overrides shipped.
        expect(fs.existsSync(path.join(REPO_ROOT, 'android-app/app/src/main/res/drawable-night'))).toBe(false);
    });

    test('wires HarmonyOS app icon and dedicated dark startWindowIcon without dead dark media overrides', () => {
        const moduleJson = fs.readFileSync(path.join(REPO_ROOT, 'harmony-app/entry/src/main/module.json5'), 'utf8');
        expect(moduleJson).toContain('"icon": "$media:app_icon"');
        expect(moduleJson).toContain('"startWindowIcon": "$media:start_window_icon"');
        expect(fs.existsSync(path.join(REPO_ROOT, 'harmony-app/entry/src/main/resources/dark/media/app_icon.png'))).toBe(false);
    });
});
