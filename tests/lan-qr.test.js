/**
 * @jest-environment jsdom
 */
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

function createFakeStream() {
    const trackA = { stop: jest.fn() };
    const trackB = { stop: jest.fn() };
    return {
        tracks: [trackA, trackB],
        stream: {
            getTracks: () => [trackA, trackB],
        },
    };
}

describe('lan-qr utility', () => {
    const originalMediaDevices = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');

    afterEach(() => {
        if (originalMediaDevices) {
            Object.defineProperty(globalThis.navigator, 'mediaDevices', originalMediaDevices);
        } else {
            delete globalThis.navigator.mediaDevices;
        }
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

    test('supportsLiveCameraScan reflects navigator.mediaDevices.getUserMedia availability', async () => {
        const { supportsLiveCameraScan } = await import('../public/scripts/util/lan-qr.js');

        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: undefined,
        });
        expect(supportsLiveCameraScan()).toBe(false);

        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: {},
        });
        expect(supportsLiveCameraScan()).toBe(false);

        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: jest.fn() },
        });
        expect(supportsLiveCameraScan()).toBe(true);
    });

    test('createCameraQrScanner stops all tracks on decode and explicit stop, and handles switchCamera', async () => {
        const { createCameraQrScanner } = await import('../public/scripts/util/lan-qr.js');
        const first = createFakeStream();
        const second = createFakeStream();
        const third = createFakeStream();
        const getUserMedia = jest.fn()
            .mockResolvedValueOnce(first.stream)
            .mockResolvedValueOnce(second.stream)
            .mockResolvedValueOnce(third.stream);

        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia },
        });

        const videoEl = { srcObject: null, play: jest.fn(async () => {}) };
        const onDecode = jest.fn();
        const onError = jest.fn();
        const decodeFrame = jest.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce('luker-sync://pair/v1?base=http%3A%2F%2F192.168.1.9%3A8000&peer=alice%4001020304');

        const scanner = createCameraQrScanner({ videoEl, onDecode, onError, decodeFrame });
        await scanner.start();
        expect(getUserMedia).toHaveBeenLastCalledWith({
            video: { facingMode: { ideal: 'environment' } },
            audio: false,
        });
        await new Promise(resolve => setTimeout(resolve, 220));
        expect(onDecode).toHaveBeenCalledWith('luker-sync://pair/v1?base=http%3A%2F%2F192.168.1.9%3A8000&peer=alice%4001020304');
        expect(first.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(first.tracks[1].stop).toHaveBeenCalledTimes(1);
        expect(videoEl.srcObject).toBeNull();

        // Explicit stop after start
        const neverDecode = jest.fn(async () => null);
        const scanner2 = createCameraQrScanner({ videoEl, onDecode, onError, decodeFrame: neverDecode });
        await scanner2.start();
        expect(videoEl.srcObject).toBe(second.stream);
        scanner2.stop();
        expect(second.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(second.tracks[1].stop).toHaveBeenCalledTimes(1);
        expect(videoEl.srcObject).toBeNull();

        // switchCamera switches facingMode and stops prior stream
        await scanner2.switchCamera();
        expect(getUserMedia).toHaveBeenLastCalledWith({
            video: { facingMode: { ideal: 'user' } },
            audio: false,
        });
        expect(videoEl.srcObject).toBe(third.stream);
        scanner2.stop();
        expect(third.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(third.tracks[1].stop).toHaveBeenCalledTimes(1);
        expect(onError).not.toHaveBeenCalled();
    });

    test('createCameraQrScanner stops late-resolving getUserMedia streams if stopped while starting', async () => {
        const { createCameraQrScanner } = await import('../public/scripts/util/lan-qr.js');
        const late = createFakeStream();
        let resolveStream;
        const getUserMedia = jest.fn(() => new Promise((resolve) => {
            resolveStream = resolve;
        }));
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia },
        });
        const videoEl = { srcObject: null, play: jest.fn(async () => {}) };
        const scanner = createCameraQrScanner({ videoEl, onDecode: jest.fn(), onError: jest.fn() });

        const startPromise = scanner.start();
        scanner.stop();
        resolveStream(late.stream);
        await startPromise;

        expect(late.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(late.tracks[1].stop).toHaveBeenCalledTimes(1);
        expect(videoEl.srcObject).toBeNull();
    });

    test('createCameraQrScanner throttles rAF frame decoding and constructs BarcodeDetector at most once', async () => {
        const { createCameraQrScanner } = await import('../public/scripts/util/lan-qr.js');
        const originalRaf = globalThis.requestAnimationFrame;
        const originalCancelRaf = globalThis.cancelAnimationFrame;
        const originalBarcodeDetector = globalThis.BarcodeDetector;
        const cam = createFakeStream();
        const cam2 = createFakeStream();
        const getUserMedia = jest.fn()
            .mockResolvedValueOnce(cam.stream)
            .mockResolvedValueOnce(cam2.stream);
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia },
        });

        let nextRafId = 1;
        const rafQueue = new Map();
        globalThis.requestAnimationFrame = jest.fn((cb) => {
            const id = nextRafId++;
            rafQueue.set(id, cb);
            return id;
        });
        globalThis.cancelAnimationFrame = jest.fn((id) => {
            rafQueue.delete(id);
        });

        const flushRaf = async (timestamp) => {
            const pending = [...rafQueue.entries()];
            rafQueue.clear();
            for (const [, cb] of pending) {
                cb(timestamp);
            }
            await new Promise(resolve => setTimeout(resolve, 0));
        };

        const detectorInstances = [];
        const detectSpy = jest.fn(async () => []);
        globalThis.BarcodeDetector = jest.fn(function MockBarcodeDetector(options) {
            detectorInstances.push(options);
            this.detect = detectSpy;
        });
        const imageData = { data: new Uint8ClampedArray(4 * 4 * 4), width: 4, height: 4 };
        const getContextSpy = jest.spyOn(globalThis.HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
            drawImage: jest.fn(),
            getImageData: jest.fn(() => imageData),
        });

        try {
            const videoEl = { srcObject: null, readyState: 2, videoWidth: 4, videoHeight: 4, play: jest.fn(async () => {}) };
            const decodeFrame = jest.fn(async () => null);
            const scanner = createCameraQrScanner({ videoEl, onDecode: jest.fn(), onError: jest.fn(), decodeFrame });
            await scanner.start();

            await flushRaf(0);
            expect(decodeFrame).toHaveBeenCalledTimes(1);
            await flushRaf(40);
            await flushRaf(90);
            await flushRaf(130);
            expect(decodeFrame).toHaveBeenCalledTimes(1);
            await flushRaf(150);
            expect(decodeFrame).toHaveBeenCalledTimes(2);
            await flushRaf(200);
            expect(decodeFrame).toHaveBeenCalledTimes(2);
            await flushRaf(300);
            expect(decodeFrame).toHaveBeenCalledTimes(3);
            scanner.stop();

            // Default frame-decode path caches a single BarcodeDetector instance across frames and camera switches.
            const unusedJsQr = jest.fn(() => null);
            const detectorScanner = createCameraQrScanner({
                videoEl,
                onDecode: jest.fn(),
                onError: jest.fn(),
                jsQrImpl: unusedJsQr,
            });
            await detectorScanner.start();
            await flushRaf(0);
            await flushRaf(50);
            await flushRaf(160);
            await flushRaf(320);
            expect(detectSpy).toHaveBeenCalledTimes(3);
            expect(globalThis.BarcodeDetector).toHaveBeenCalledTimes(1);
            expect(detectorInstances).toEqual([{ formats: ['qr_code'] }]);

            await detectorScanner.switchCamera();
            await flushRaf(340);
            expect(detectSpy).toHaveBeenCalledTimes(4);
            expect(globalThis.BarcodeDetector).toHaveBeenCalledTimes(1);
            detectorScanner.stop();
        } finally {
            getContextSpy.mockRestore();
            globalThis.requestAnimationFrame = originalRaf;
            globalThis.cancelAnimationFrame = originalCancelRaf;
            globalThis.BarcodeDetector = originalBarcodeDetector;
        }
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

