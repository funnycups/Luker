// SPDX-License-Identifier: AGPL-3.0-or-later

const QR_QUIET_ZONE_MODULES = 4;
const QR_ERROR_CORRECTION = 'M';
// Throttle live camera QR decoding to ~7 fps (within the 6–8 fps mobile frame budget)
// so continuous scanning does not saturate the main thread or battery.
const CAMERA_DECODE_INTERVAL_MS = 140;

async function loadQrTools(overrides = {}) {
    if (overrides.qrcodeImpl && overrides.jsQrImpl) {
        return { qrcode: overrides.qrcodeImpl, jsQR: overrides.jsQrImpl };
    }
    const { getQrTools } = await import('../../lib.js');
    const tools = await getQrTools();
    return {
        qrcode: overrides.qrcodeImpl || tools.qrcode,
        jsQR: overrides.jsQrImpl || tools.jsQR,
    };
}

/**
 * Renders text as a standalone QR SVG with an explicit white quiet zone.
 * Loads the optional QR bundle lazily unless `qrcodeImpl` is supplied.
 * @param {string} text
 * @param {{ qrcodeImpl?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function renderQrSvg(text, { qrcodeImpl } = {}) {
    if (typeof text !== 'string' || !text.length) {
        throw new TypeError('QR payload must be a non-empty string.');
    }
    const { qrcode } = qrcodeImpl
        ? { qrcode: qrcodeImpl }
        : await loadQrTools();
    const qr = qrcode(0, QR_ERROR_CORRECTION);
    qr.addData(text, 'Byte');
    qr.make();
    const moduleCount = qr.getModuleCount();
    const total = moduleCount + QR_QUIET_ZONE_MODULES * 2;
    const segments = [];
    for (let row = 0; row < moduleCount; row++) {
        for (let col = 0; col < moduleCount; col++) {
            if (qr.isDark(row, col)) {
                segments.push(`M${col + QR_QUIET_ZONE_MODULES} ${row + QR_QUIET_ZONE_MODULES}h1v1h-1z`);
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${segments.join('')}" fill="#000000"/></svg>`;
}

function resolveBarcodeDetector(barcodeDetector) {
    if (barcodeDetector !== undefined) {
        return barcodeDetector;
    }
    if (typeof globalThis.BarcodeDetector === 'function') {
        try {
            return new globalThis.BarcodeDetector({ formats: ['qr_code'] });
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Decodes a QR code from RGBA pixel data. Prefers `BarcodeDetector` when
 * available and falls back to `jsQR` when absent, empty, or failing.
 * @param {{ data: Uint8ClampedArray, width: number, height: number }} imageData
 * @param {{ jsQrImpl?: Function, barcodeDetector?: { detect: Function } | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function decodeQrFromImageData(imageData, { jsQrImpl, barcodeDetector } = {}) {
    if (!imageData || !imageData.data || !(imageData.width > 0) || !(imageData.height > 0)) {
        throw new TypeError('Invalid image data for QR decoding.');
    }
    const detector = resolveBarcodeDetector(barcodeDetector);
    if (detector && typeof detector.detect === 'function') {
        try {
            const results = await detector.detect(imageData);
            const rawValue = Array.isArray(results)
                ? results.find(item => typeof item?.rawValue === 'string' && item.rawValue.length > 0)?.rawValue
                : null;
            if (rawValue) {
                return rawValue;
            }
        } catch {
            // Fall through to deterministic jsQR decoding when platform detector throws.
        }
    }
    const { jsQR } = jsQrImpl
        ? { jsQR: jsQrImpl }
        : await loadQrTools();
    const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: 'attemptBoth',
    });
    return decoded?.data ? decoded.data : null;
}

async function loadImageSourceFromFile(file) {
    if (typeof globalThis.createImageBitmap === 'function') {
        const bitmap = await globalThis.createImageBitmap(file);
        return {
            source: bitmap,
            width: bitmap.width,
            height: bitmap.height,
            cleanup: () => bitmap.close?.(),
        };
    }
    const objectUrl = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Could not decode image file.'));
            el.src = objectUrl;
        });
        return {
            source: img,
            width: img.naturalWidth || img.width,
            height: img.naturalHeight || img.height,
            cleanup: () => URL.revokeObjectURL(objectUrl),
        };
    } catch (error) {
        URL.revokeObjectURL(objectUrl);
        throw error;
    }
}

/**
 * Decodes a QR code from a user-selected image file.
 * @param {File | Blob} file
 * @param {{ jsQrImpl?: Function, barcodeDetector?: { detect: Function } | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function decodeQrFromFile(file, options = {}) {
    if (!file) {
        throw new TypeError('Image file is required.');
    }
    const loaded = await loadImageSourceFromFile(file);
    const canvas = document.createElement('canvas');
    try {
        canvas.width = loaded.width;
        canvas.height = loaded.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
            throw new Error('Canvas 2D context is unavailable.');
        }
        ctx.drawImage(loaded.source, 0, 0, loaded.width, loaded.height);
        const imageData = ctx.getImageData(0, 0, loaded.width, loaded.height);
        return await decodeQrFromImageData(imageData, options);
    } finally {
        loaded.cleanup();
        canvas.width = 0;
        canvas.height = 0;
    }
}

/**
 * Returns whether live camera QR scanning is available in this runtime.
 * @returns {boolean}
 */
export function supportsLiveCameraScan() {
    return Boolean(globalThis.navigator?.mediaDevices?.getUserMedia);
}

function stopMediaStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const track of stream.getTracks()) {
        track?.stop?.();
    }
}

/**
 * Creates a live camera QR scanner that guarantees all MediaStreamTracks are
 * stopped on decode, explicit `stop()`, error, or camera switch.
 * @param {object} options
 * @param {HTMLVideoElement | { srcObject: any, readyState?: number, videoWidth?: number, videoHeight?: number, play?: Function }} options.videoEl
 * @param {(text: string) => void} options.onDecode
 * @param {(error: unknown) => void} [options.onError]
 * @param {(videoEl: any) => Promise<string | null>} [options.decodeFrame]
 * @param {Function} [options.jsQrImpl]
 * @param {{ detect: Function } | null} [options.barcodeDetector]
 * @returns {{ start: () => Promise<void>, switchCamera: () => Promise<void>, stop: () => void }}
 */
export function createCameraQrScanner({
    videoEl,
    onDecode,
    onError,
    decodeFrame,
    jsQrImpl,
    barcodeDetector,
} = {}) {
    let active = false;
    let sessionId = 0;
    let stream = null;
    let rafId = null;
    let timerId = null;
    let facingMode = 'environment';
    let canvas = null;
    let lastDecodeAt = null;
    let detectorResolved = barcodeDetector !== undefined;
    let cachedDetector = barcodeDetector ?? null;

    function getScannerBarcodeDetector() {
        if (!detectorResolved) {
            detectorResolved = true;
            cachedDetector = resolveBarcodeDetector(undefined);
        }
        return cachedDetector;
    }

    function clearScheduled() {
        if (rafId !== null && typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(rafId);
        }
        rafId = null;
        if (timerId !== null) {
            clearTimeout(timerId);
        }
        timerId = null;
    }

    function stop() {
        active = false;
        sessionId += 1;
        lastDecodeAt = null;
        clearScheduled();
        stopMediaStream(stream);
        stream = null;
        if (videoEl) {
            videoEl.srcObject = null;
        }
        if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
            canvas = null;
        }
    }

    function scheduleNext(currentSession) {
        if (!active || currentSession !== sessionId) return;
        if (typeof globalThis.requestAnimationFrame === 'function') {
            rafId = globalThis.requestAnimationFrame((timestamp) => {
                rafId = null;
                void scanTick(currentSession, timestamp);
            });
        } else {
            timerId = setTimeout(() => {
                timerId = null;
                void scanTick(currentSession);
            }, CAMERA_DECODE_INTERVAL_MS);
        }
    }

    async function defaultDecodeFrame() {
        if (!videoEl || !(videoEl.readyState >= 2) || !(videoEl.videoWidth > 0) || !(videoEl.videoHeight > 0)) {
            return null;
        }
        if (!canvas) {
            canvas = document.createElement('canvas');
        }
        if (canvas.width !== videoEl.videoWidth || canvas.height !== videoEl.videoHeight) {
            canvas.width = videoEl.videoWidth;
            canvas.height = videoEl.videoHeight;
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        return await decodeQrFromImageData(imageData, { jsQrImpl, barcodeDetector: getScannerBarcodeDetector() });
    }

    async function scanTick(currentSession, timestamp) {
        if (!active || currentSession !== sessionId) return;
        const now = typeof timestamp === 'number' && Number.isFinite(timestamp)
            ? timestamp
            : (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now());
        if (lastDecodeAt !== null && (now - lastDecodeAt) < CAMERA_DECODE_INTERVAL_MS) {
            scheduleNext(currentSession);
            return;
        }
        lastDecodeAt = now;
        let decoded = null;
        try {
            decoded = decodeFrame
                ? await decodeFrame(videoEl)
                : await defaultDecodeFrame();
        } catch (error) {
            if (!active || currentSession !== sessionId) return;
            stop();
            onError?.(error);
            return;
        }
        if (!active || currentSession !== sessionId) return;
        if (typeof decoded === 'string' && decoded.length > 0) {
            stop();
            onDecode?.(decoded);
            return;
        }
        scheduleNext(currentSession);
    }

    async function start() {
        stop();
        if (!supportsLiveCameraScan()) {
            onError?.(new Error('Camera scanning is not available in this browser.'));
            return;
        }
        active = true;
        const currentSession = sessionId;
        let acquired = null;
        try {
            acquired = await globalThis.navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: facingMode } },
                audio: false,
            });
        } catch (error) {
            if (currentSession === sessionId) {
                stop();
                onError?.(error);
            }
            return;
        }
        if (!active || currentSession !== sessionId) {
            stopMediaStream(acquired);
            return;
        }
        stream = acquired;
        if (videoEl) {
            videoEl.srcObject = acquired;
            try {
                await videoEl.play?.();
            } catch {
                // Keep scanning active when autoplay promise is interrupted or stubbed; stop() cleans up tracks.
            }
        }
        if (!active || currentSession !== sessionId) {
            return;
        }
        scheduleNext(currentSession);
    }

    async function switchCamera() {
        facingMode = facingMode === 'environment' ? 'user' : 'environment';
        await start();
    }

    return { start, switchCamera, stop };
}
