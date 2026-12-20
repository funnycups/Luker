/**
 * @jest-environment jsdom
 */
import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';
import qrcode from 'qrcode-generator';
import jsQR from 'jsqr';

jest.unstable_mockModule('../public/script.js', () => ({
    characters: [],
    confirmChatSwitchGuard: jest.fn(async () => true),
    getCharacters: jest.fn(async () => {}),
    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    openCharacterChat: jest.fn(async () => {}),
    selectCharacterById: jest.fn(async () => {}),
}));

jest.unstable_mockModule('../public/scripts/group-chats.js', () => ({
    getGroups: jest.fn(async () => {}),
    groups: [],
    openGroupById: jest.fn(async () => {}),
    openGroupChat: jest.fn(async () => {}),
    selected_group: null,
}));

jest.unstable_mockModule('fflate', () => ({
    gzipSync: () => new Uint8Array(),
    gzip: () => {},
}));

let buildPairLink;
let parsePairLink;
let DataPages;
let createSyncSource;
let encodeLanWordCode;

beforeAll(async () => {
    ({ buildPairLink, parsePairLink } = await import('../public/scripts/lan-sync.js'));
    ({ DataPages } = await import('../public/scripts/data-window.js'));
    ({ createSyncSource } = await import('../public/scripts/data-window-sync.js'));
    ({ encodeLanWordCode } = await import('../public/scripts/util/lan-pair-code.js'));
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

describe('DataPages and createSyncSource pairing redesign', () => {
    const originalFetch = globalThis.fetch;
    const originalMediaDevices = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaDevices');
    let openWindows = [];

    afterEach(() => {
        while (openWindows.length) {
            openWindows.pop().destroy();
        }
        globalThis.fetch = originalFetch;
        if (originalMediaDevices) {
            Object.defineProperty(globalThis.navigator, 'mediaDevices', originalMediaDevices);
        } else {
            delete globalThis.navigator.mediaDevices;
        }
    });

    function createWindowHarness(stateOverrides = {}) {
        const state = {
            handle: 'alice',
            isAdmin: true,
            available: true,
            unavailableReason: '',
            statusError: false,
            listError: false,
            device: { label: 'Phone', placeholder: 'Phone' },
            schedule: { idle: 60, poll: 300 },
            syncCategories: [
                ['Characters & chats', [['worlds', 'Worlds', false, 'World books', []]]],
            ],
            backupCategories: [],
            backends: [],
            conflicts: [],
            notices: [],
            lanListener: null,
            ...stateOverrides,
        };
        const subs = new Set();
        const emit = () => {
            for (const fn of subs) fn();
        };
        const syncSource = createSyncSource(state, emit);
        const provider = {
            snapshot: () => state,
            subscribe: (fn) => {
                subs.add(fn);
                return () => subs.delete(fn);
            },
            currentHandle: () => 'alice',
            createPairLink: (args) => syncSource.createPairLink(args),
            selectPairAddress: (peerId, addr) => syncSource.selectPairAddress(peerId, addr),
            acceptPair: (args) => syncSource.acceptPair(args),
            parsePairLink: (link) => syncSource.parsePairLink(link),
            isBusy: () => false,
        };
        const root = document.createElement('div');
        document.body.appendChild(root);
        const win = new DataPages(root, provider, { tab: 'sync', handle: 'alice' });
        openWindows.push(win);
        win.render();
        return { root, win, state, syncSource };
    }

    test('createPairLink returns diagnostic payloads on permission_denied and pinned_unavailable without throwing', async () => {
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/sync/v1/pair/start') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        peerId: null,
                        label: '',
                        labelAuto: true,
                        peerBaseUrl: 'http://127.0.0.1:8000',
                        candidateBaseUrls: [],
                        candidateDetails: [],
                        categories: ['worlds'],
                        pairCode: null,
                        shortToken: null,
                        wordCodes: {},
                        lanStatus: 'permission_denied',
                        pinnedAddress: null,
                        lanListener: null,
                    }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const { root, win } = createWindowHarness();
        win.push('pairNew');
        root.querySelector('[data-act="pair-gen"]').click();
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(root.querySelector('[data-pair-status="permission_denied"]')).not.toBeNull();
        expect(root.querySelector('[data-qr-slot]')).toBeNull();
        expect(root.querySelector('.dw-word-card')).toBeNull();
        expect(root.querySelector('.dw-linkbox')).toBeNull();

        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/sync/v1/pair/start') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        peerId: null,
                        label: '',
                        labelAuto: true,
                        peerBaseUrl: 'http://127.0.0.1:8000',
                        candidateBaseUrls: [],
                        candidateDetails: [],
                        categories: ['worlds'],
                        pairCode: null,
                        shortToken: null,
                        wordCodes: {},
                        lanStatus: 'pinned_unavailable',
                        pinnedAddress: '192.168.10.2',
                        lanListener: null,
                    }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        root.querySelector('[data-act="pair-gen"]').click();
        await new Promise(resolve => setTimeout(resolve, 10));

        const banner = root.querySelector('[data-pair-status="pinned_unavailable"]');
        expect(banner).not.toBeNull();
        expect(banner.textContent).toContain('192.168.10.2');
        expect(root.querySelector('[data-qr-slot]')).toBeNull();
        expect(root.querySelector('.dw-word-card')).toBeNull();
    });

    test('viewPairNew hides primary QR/copy on no_lan, renders clickable interfaces on deprioritized_only, and shows Pending device card', async () => {
        const wordEncoded = encodeLanWordCode({ baseUrl: 'http://100.64.0.12:8000', shortToken: '00abcde' });
        let callIndex = 0;
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/sync/v1/availability') {
                return { ok: true, status: 200, json: async () => ({ available: true }) };
            }
            if (url === '/api/sync/v1/status') {
                return { ok: true, status: 200, json: async () => ({ ok: true, backends: {}, conflicts: [], notices: [], errors: {} }) };
            }
            if (url === '/api/sync/v1/categories') {
                return { ok: true, status: 200, json: async () => ({ categories: [{ id: 'worlds', displayKey: 'sync.category.worlds', syncDefault: 'on' }] }) };
            }
            if (url === '/api/users/me') {
                return { ok: true, status: 200, json: async () => ({ handle: 'alice' }) };
            }
            if (url === '/api/sync/v1/backends') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        backends: {
                            'alice@01020304': {
                                kind: 'lan',
                                label: '',
                                labelAuto: true,
                                categories: ['worlds'],
                                lastSync: {},
                                lan: {},
                            },
                        },
                        running: {},
                        schedule: { idleSeconds: 60, pollSeconds: 300 },
                        device: { label: 'Phone' },
                        lanListener: null,
                    }),
                };
            }
            if (url === '/api/sync/v1/pair/start') {
                callIndex += 1;
                if (callIndex === 1) {
                    return {
                        ok: true,
                        status: 200,
                        json: async () => ({
                            peerId: 'alice@01020304',
                            label: '',
                            labelAuto: true,
                            peerBaseUrl: 'http://127.0.0.1:8000',
                            candidateBaseUrls: [],
                            candidateDetails: [],
                            categories: ['worlds'],
                            pairCode: 'e'.repeat(64),
                            shortToken: '00abcde',
                            wordCodes: {},
                            lanStatus: 'no_lan',
                            pinnedAddress: null,
                            lanListener: null,
                        }),
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        peerId: 'alice@01020304',
                        label: '',
                        labelAuto: true,
                        peerBaseUrl: 'http://127.0.0.1:8000',
                        candidateBaseUrls: ['http://100.64.0.12:8000'],
                        candidateDetails: [{ url: 'http://100.64.0.12:8000', address: '100.64.0.12', iface: 'utun4', tier: 'deprioritized', autoSelect: false }],
                        categories: ['worlds'],
                        pairCode: 'e'.repeat(64),
                        shortToken: '00abcde',
                        wordCodes: { 'http://100.64.0.12:8000': wordEncoded.code },
                        lanStatus: 'deprioritized_only',
                        pinnedAddress: null,
                        lanListener: null,
                    }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const { root, win, state, syncSource } = createWindowHarness();
        await syncSource.start();
        win.push('pairNew');
        root.querySelector('[data-act="pair-gen"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));

        expect(state.backends[0].label).toBe('Pending device');
        expect(root.querySelector('[data-pair-status="no_lan"]')).not.toBeNull();
        expect(root.querySelector('[data-qr-slot]')).toBeNull();
        expect(root.querySelector('.dw-word-card')).toBeNull();
        const details = root.querySelector('details');
        expect(details).not.toBeNull();
        expect(details.open).toBe(false);

        root.querySelector('[data-act="pair-gen"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));

        expect(root.querySelector('[data-pair-status="deprioritized_only"]')).not.toBeNull();
        expect(root.querySelector('[data-qr-slot]')).toBeNull();
        const pickBtn = root.querySelector('[data-act="pair-pick-addr"]');
        expect(pickBtn).not.toBeNull();
        pickBtn.click();
        await new Promise(resolve => setTimeout(resolve, 150));

        const qrSlot = root.querySelector('[data-qr-slot]');
        expect(qrSlot?.querySelector('svg')).not.toBeNull();
        expect(root.querySelector('.dw-word-pills').textContent).toBe(wordEncoded.words.join(''));
        syncSource.stop();
    });

    test('viewPairExist gates Scan QR code button, stops camera on tab switch, submits word codes with inherited categories, and clears on PAIR_CODE_LOCKED', async () => {
        jest.spyOn(globalThis.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: undefined,
        });

        const { root, win } = createWindowHarness();
        win.push('pairExist');
        expect(root.querySelector('[data-act="qr-scan-start"]')).toBeNull();
        expect(root.querySelector('[data-act="qr-import"]')).not.toBeNull();

        const cam = createFakeStream();
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: jest.fn(async () => cam.stream) },
        });
        win.rerender();
        expect(root.querySelector('[data-act="qr-scan-start"]')).not.toBeNull();

        root.querySelector('[data-act="qr-scan-start"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(root.querySelector('.dw-qr-viewfinder')).not.toBeNull();

        await win.onClick({ target: { closest: (sel) => (sel === '[data-act="tab"]' ? { dataset: { act: 'tab', tab: 'settings' } } : sel === '[data-act]' ? { dataset: { act: 'tab', tab: 'settings' } } : null) } });
        expect(cam.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(cam.tracks[1].stop).toHaveBeenCalledTimes(1);

        // Return to pairExist and test word-code feedback + inherited categories + PAIR_CODE_LOCKED
        win.tab = 'sync';
        win.rerender();
        const input = root.querySelector('[data-model="top.form.link"]');
        input.value = 'abandon zzzzword cloud stone tiger';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(root.querySelector('[data-region="pair-parse-hint"]').textContent).toContain('zzzzword');

        const encoded = encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: '1234567' });
        let acceptPayload = null;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/sync/v1/pair/accept') {
                acceptPayload = JSON.parse(init.body);
                return {
                    ok: false,
                    status: 401,
                    json: async () => ({ code: 'PAIR_CODE_LOCKED', error: 'locked' }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        input.value = encoded.code;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(root.querySelector('[data-region="pair-parse-hint"]').textContent).toContain('http://192.168.1.42:8000');

        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));

        expect(acceptPayload).toEqual({
            peerBaseUrl: 'http://192.168.1.42:8000',
            label: '',
            categories: [],
            pairCode: null,
            pairShortToken: '1234567',
            peerAuth: null,
        });
        expect(root.querySelector('.dw-err').textContent).toContain('Too many invalid pairing code attempts');
        expect(root.querySelector('[data-model="top.form.link"]').value).toBe('');
    });

    test('pairAccept stops an active camera scanner even when invoked directly while the viewfinder is open', async () => {
        jest.spyOn(globalThis.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
        const cam = createFakeStream();
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia: jest.fn(async () => cam.stream) },
        });
        const encoded = encodeLanWordCode({ baseUrl: 'http://192.168.1.42:8000', shortToken: '0011223' });
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/sync/v1/pair/accept') {
                return { ok: true, status: 200, json: async () => ({ ok: true, backendId: 'alice@01020304', label: 'Desktop' }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const { root, win } = createWindowHarness();
        win.push('pairExist');
        root.querySelector('[data-act="qr-scan-start"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(root.querySelector('.dw-qr-viewfinder')).not.toBeNull();

        const input = root.querySelector('[data-model="top.form.link"]');
        input.value = encoded.code;
        input.dispatchEvent(new Event('input', { bubbles: true }));

        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));

        expect(cam.tracks[0].stop).toHaveBeenCalledTimes(1);
        expect(cam.tracks[1].stop).toHaveBeenCalledTimes(1);
        expect(root.querySelector('.dw-qr-viewfinder')).toBeNull();
    });

    test('deprioritized_only rolls back selection and hides QR and word code when first /listener/select fails', async () => {
        const wordEncoded = encodeLanWordCode({ baseUrl: 'http://100.64.0.12:8000', shortToken: '00abcde' });
        globalThis.fetch = jest.fn(async (url) => {
            if (url === '/api/sync/v1/availability') {
                return { ok: true, status: 200, json: async () => ({ available: true }) };
            }
            if (url === '/api/sync/v1/categories') {
                return { ok: true, status: 200, json: async () => ({ categories: [{ id: 'worlds', displayKey: 'sync.category.worlds', syncDefault: 'on' }] }) };
            }
            if (url === '/api/users/me') {
                return { ok: true, status: 200, json: async () => ({ handle: 'alice' }) };
            }
            if (url === '/api/sync/v1/status') {
                return { ok: true, status: 200, json: async () => ({ ok: true, backends: {}, conflicts: [], notices: [], errors: {} }) };
            }
            if (url === '/api/sync/v1/backends') {
                return { ok: true, status: 200, json: async () => ({ backends: {}, running: {}, schedule: { idleSeconds: 60, pollSeconds: 300 }, device: { label: 'Phone' }, lanListener: null }) };
            }
            if (url === '/api/sync/v1/pair/start') {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        peerId: 'alice@01020304',
                        label: '',
                        labelAuto: true,
                        peerBaseUrl: 'http://127.0.0.1:8000',
                        candidateBaseUrls: ['http://100.64.0.12:8000'],
                        candidateDetails: [{ url: 'http://100.64.0.12:8000', address: '100.64.0.12', iface: 'utun4', tier: 'deprioritized', autoSelect: false }],
                        categories: ['worlds'],
                        pairCode: 'e'.repeat(64),
                        shortToken: '00abcde',
                        wordCodes: { 'http://100.64.0.12:8000': wordEncoded.code },
                        lanStatus: 'deprioritized_only',
                        pinnedAddress: null,
                        lanListener: { mode: 'managed', active: false, endpoints: [], errors: [] },
                    }),
                };
            }
            if (url === '/api/sync/v1/listener/select') {
                return {
                    ok: false,
                    status: 500,
                    json: async () => ({ code: 'LAN_LISTENER_FAILED', error: 'bind failed' }),
                };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        const { root, win, syncSource } = createWindowHarness();
        await syncSource.start();
        win.push('pairNew');
        root.querySelector('[data-act="pair-gen"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));

        root.querySelector('[data-act="pair-pick-addr"]').click();
        await new Promise(resolve => setTimeout(resolve, 25));

        expect(root.querySelector('[data-act="pair-pick-addr"].on')).toBeNull();
        expect(root.querySelector('[data-qr-slot]')).toBeNull();
        expect(root.querySelector('.dw-word-card')).toBeNull();
        expect(root.querySelector('.dw-banner.error')).not.toBeNull();
        syncSource.stop();
    });

    test('parse-link keeps <details> fields, category chips, inherit hint, and error in sync without losing focus, and resets link-populated fields when clearing or switching to word code', async () => {
        const { root, win } = createWindowHarness({
            syncCategories: [
                ['Characters & chats', [
                    ['worlds', 'Worlds', false, 'World books', []],
                    ['characters', 'Characters', true, 'Characters', []],
                ]],
            ],
        });
        win.push('pairExist');
        win.top.error = 'stale error';
        win.rerender();

        const linkInput = root.querySelector('[data-model="top.form.link"]');
        linkInput.focus();
        const link = buildPairLink({
            peerBaseUrl: 'http://192.168.1.50:8000',
            peerId: 'alice@01020304',
            label: 'Desktop',
            categories: ['characters'],
            pairCode: 'f'.repeat(64),
        });
        linkInput.value = link;
        linkInput.setSelectionRange(10, 10);
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));

        expect(document.activeElement).toBe(linkInput);
        expect(linkInput.selectionStart).toBe(10);
        expect(root.querySelector('[data-model="top.form.url"]').value).toBe('http://192.168.1.50:8000');
        expect(root.querySelector('[data-model="top.form.peerId"]').value).toBe('alice@01020304');
        expect(root.querySelector('[data-model="top.form.label"]').value).toBe('Desktop');
        expect(root.querySelector('[data-act="cat"][data-id="characters"]').classList.contains('on')).toBe(true);
        expect(root.querySelector('[data-act="cat"][data-id="worlds"]').classList.contains('on')).toBe(false);
        expect(root.querySelector('[data-region="pair-error"]').innerHTML).toBe('');
        expect(root.querySelector('.dw-pair-inherit')).toBeNull();

        // Clear link -> link-populated label & categories reset cleanly
        linkInput.value = '';
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));
        expect(root.querySelector('[data-model="top.form.url"]').value).toBe('');
        expect(root.querySelector('[data-model="top.form.peerId"]').value).toBe('');
        expect(root.querySelector('[data-model="top.form.label"]').value).toBe('');
        expect(root.querySelector('[data-act="cat"][data-id="worlds"]').classList.contains('on')).toBe(true);
        expect(root.querySelector('[data-act="cat"][data-id="characters"]').classList.contains('on')).toBe(false);

        // Paste link again, then switch directly to word code -> inherits sender categories (sends []) and clears link label
        linkInput.value = link;
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));
        const encoded = encodeLanWordCode({ baseUrl: 'http://192.168.1.77:8000', shortToken: '00fedcb' });
        linkInput.value = encoded.code;
        linkInput.dispatchEvent(new Event('input', { bubbles: true }));

        expect(root.querySelector('[data-model="top.form.url"]').value).toBe('http://192.168.1.77:8000');
        expect(root.querySelector('[data-model="top.form.peerId"]').value).toBe('');
        expect(root.querySelector('[data-model="top.form.label"]').value).toBe('');
        expect(root.querySelector('[data-act="cat"][data-id="worlds"]').classList.contains('on')).toBe(true);
        expect(root.querySelector('[data-act="cat"][data-id="characters"]').classList.contains('on')).toBe(false);
        expect(root.querySelector('.dw-pair-inherit')).not.toBeNull();

        let acceptPayload = null;
        globalThis.fetch = jest.fn(async (url, init = {}) => {
            if (url === '/api/sync/v1/pair/accept') {
                acceptPayload = JSON.parse(init.body);
                return { ok: true, status: 200, json: async () => ({ ok: true, backendId: 'alice@01020304', label: 'Sender' }) };
            }
            return { ok: true, status: 200, json: async () => ({}) };
        });

        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(acceptPayload).toEqual({
            peerBaseUrl: 'http://192.168.1.77:8000',
            label: '',
            categories: [],
            pairCode: null,
            pairShortToken: '00fedcb',
            peerAuth: null,
        });

        // Manually typed label and clicked category survive switching from link to word code
        win.push('pairExist');
        const linkInput2 = root.querySelector('[data-model="top.form.link"]');
        linkInput2.value = link;
        linkInput2.dispatchEvent(new Event('input', { bubbles: true }));
        const labelInput2 = root.querySelector('[data-model="top.form.label"]');
        labelInput2.value = 'My Custom PC';
        labelInput2.dispatchEvent(new Event('input', { bubbles: true }));
        root.querySelector('[data-act="cat"][data-id="worlds"]').click();

        const liveLinkInput2 = root.querySelector('[data-model="top.form.link"]');
        liveLinkInput2.value = encoded.code;
        liveLinkInput2.dispatchEvent(new Event('input', { bubbles: true }));
        expect(root.querySelector('[data-model="top.form.label"]').value).toBe('My Custom PC');
        expect(root.querySelector('.dw-pair-inherit')).toBeNull();

        acceptPayload = null;
        root.querySelector('[data-act="pair-accept"]').click();
        await new Promise(resolve => setTimeout(resolve, 15));
        expect(acceptPayload.label).toBe('My Custom PC');
        expect(acceptPayload.categories).toEqual(['characters', 'worlds']);
    });

    test('handleQrDecoded renders invalid-QR error message once without duplicating parse hint', async () => {
        const { root, win } = createWindowHarness();
        win.push('pairExist');
        await win.handleQrDecoded('https://example.com/not-a-pairing-code');
        expect(root.querySelector('[data-region="pair-parse-hint"]').textContent).toBe('');
        expect(root.querySelector('[data-region="pair-error"]').textContent).toBe('This QR code is not a valid Luker pairing code.');
    });
});
