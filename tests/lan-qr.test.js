import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

jest.unstable_mockModule('../public/script.js', () => ({
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));

let buildPairLink;
let parsePairLink;

beforeAll(async () => {
    ({ buildPairLink, parsePairLink } = await import('../public/scripts/lan-sync.js'));
});

function rasterizeQrSvg(svg, scale = 4) {
    const viewBoxMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
    if (!viewBoxMatch) {
        throw new Error('SVG is missing integer viewBox');
    }
    const gridW = Number(viewBoxMatch[1]);
    const gridH = Number(viewBoxMatch[2]);
    const width = gridW * scale;
    const height = gridH * scale;
    const data = new Uint8ClampedArray(width * height * 4);
    data.fill(255);

    const pathMatch = /<path[^>]*d="([^"]+)"[^>]*\/>/.exec(svg);
    if (!pathMatch) {
        throw new Error('SVG is missing dark module path');
    }
    const cellRe = /M(\d+)\s+(\d+)h1v1h-1z/g;
    let match;
    while ((match = cellRe.exec(pathMatch[1])) !== null) {
        const cx = Number(match[1]);
        const cy = Number(match[2]);
        for (let py = 0; py < scale; py++) {
            for (let px = 0; px < scale; px++) {
                const offset = ((cy * scale + py) * width + (cx * scale + px)) * 4;
                data[offset] = 0;
                data[offset + 1] = 0;
                data[offset + 2] = 0;
                data[offset + 3] = 255;
            }
        }
    }
    return { data, width, height };
}

describe('lan-qr utility', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('renderQrSvg produces valid white-quiet-zone SVG and round-trips through real jsQR', async () => {
        const { renderQrSvg, decodeQrFromImageData } = await import('../public/scripts/util/lan-qr.js');
        const pairLink = buildPairLink({
            peerBaseUrl: 'http://192.168.1.42:8000',
            alternateBaseUrls: ['http://10.0.0.5:8000', 'http://172.20.10.2:8000'],
            peerId: 'alice@01020304',
            label: 'Desktop',
            categories: ['characters', 'chats'],
            pairCode: 'a'.repeat(64),
        });

        const svg = await renderQrSvg(pairLink, { qrcodeImpl: qrcode });
        expect(svg).toMatch(/^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
        expect(svg).toMatch(/<rect[^>]*fill="#ffffff"/i);
        expect(svg).toMatch(/<path[^>]*fill="#000000"/i);

        const imageData = rasterizeQrSvg(svg, 4);
        const decoded = await decodeQrFromImageData(imageData, {
            jsQrImpl: jsQR,
            barcodeDetector: null,
        });
        expect(decoded).toBe(pairLink);

        await expect(renderQrSvg('', { qrcodeImpl: qrcode })).rejects.toThrow();
    });

    test('decodeQrFromImageData prefers BarcodeDetector and falls back to jsQR when absent, empty, or throwing', async () => {
        const { renderQrSvg, decodeQrFromImageData } = await import('../public/scripts/util/lan-qr.js');
        const text = 'luker-sync://pair/v1?base=http%3A%2F%2F192.168.1.8%3A8000&peer=bob%40deadbeef';
        const svg = await renderQrSvg(text, { qrcodeImpl: qrcode });
        const imageData = rasterizeQrSvg(svg, 4);

        const detectorHit = { detect: jest.fn(async () => [{ rawValue: 'from-barcode-detector' }]) };
        const unusedJsQr = jest.fn(() => null);
        await expect(decodeQrFromImageData(imageData, {
            barcodeDetector: detectorHit,
            jsQrImpl: unusedJsQr,
        })).resolves.toBe('from-barcode-detector');
        expect(detectorHit.detect).toHaveBeenCalledWith(imageData);
        expect(unusedJsQr).not.toHaveBeenCalled();

        const detectorThrows = { detect: jest.fn(async () => { throw new Error('unsupported'); }) };
        await expect(decodeQrFromImageData(imageData, {
            barcodeDetector: detectorThrows,
            jsQrImpl: jsQR,
        })).resolves.toBe(text);

        const detectorEmpty = { detect: jest.fn(async () => []) };
        await expect(decodeQrFromImageData(imageData, {
            barcodeDetector: detectorEmpty,
            jsQrImpl: jsQR,
        })).resolves.toBe(text);

        await expect(decodeQrFromImageData(imageData, {
            barcodeDetector: null,
            jsQrImpl: jsQR,
        })).resolves.toBe(text);

        const blank = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
        await expect(decodeQrFromImageData(blank, {
            barcodeDetector: null,
            jsQrImpl: jsQR,
        })).resolves.toBeNull();
    });
});

describe('buildPairLink / parsePairLink alt parameter', () => {
    test('round-trips alternateBaseUrls via alt while deduplicating and excluding primary base', () => {
        const link = buildPairLink({
            peerBaseUrl: 'http://192.168.1.42:8000',
            alternateBaseUrls: [
                'http://192.168.1.42:8000',
                'http://10.0.0.9:8000',
                'http://10.0.0.9:8000',
                'http://172.20.10.2:8000',
                '',
            ],
            peerId: 'alice@01020304',
            label: 'Laptop',
            categories: ['characters', 'chats'],
            pairCode: 'c'.repeat(64),
        });
        const parsedUrl = new URL(link);
        expect(parsedUrl.searchParams.get('alt')).toBe('http://10.0.0.9:8000,http://172.20.10.2:8000');

        const parsed = parsePairLink(link);
        expect(parsed).toEqual({
            peerBaseUrl: 'http://192.168.1.42:8000',
            alternateBaseUrls: ['http://10.0.0.9:8000', 'http://172.20.10.2:8000'],
            peerId: 'alice@01020304',
            label: 'Laptop',
            categories: ['characters', 'chats'],
            pairCode: 'c'.repeat(64),
        });
    });

    test('remains compatible with legacy pairing links without alt', () => {
        const legacy = 'luker-sync://pair/v1?base=http%3A%2F%2F192.168.1.42%3A8000&peer=alice%4001020304&label=Phone&cats=worlds&code=' + 'd'.repeat(64);
        const parsed = parsePairLink(legacy);
        expect(parsed).toEqual({
            peerBaseUrl: 'http://192.168.1.42:8000',
            alternateBaseUrls: [],
            peerId: 'alice@01020304',
            label: 'Phone',
            categories: ['worlds'],
            pairCode: 'd'.repeat(64),
        });
    });
});
