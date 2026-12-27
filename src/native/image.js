import { getNativeBinding } from './binding.js';

export const NATIVE_DECODE_FORMATS = Object.freeze(new Set(['png', 'jpeg', 'webp', 'bmp', 'gif']));

/**
 * Returns the native C++20 image engine namespace when loaded and enabled, or
 * `null` when no native binding is attached.
 * @returns {Record<string, any> | null}
 */
export function getNativeImageEngine() {
    const binding = getNativeBinding();
    if (!binding?.capabilities?.image || !binding.image) {
        return null;
    }
    return binding.image;
}

/**
 * Sniffs whether a buffer's leading magic bytes belong to a format handled by
 * the native C++20 decoder (`png`, `jpeg`, `webp`, `bmp`, `gif`).
 * Does not decode pixels; returns `null` for unrecognized or non-native formats
 * such as TIFF or AVIF.
 * @param {Buffer | Uint8Array | null | undefined} buffer
 * @returns {'png' | 'jpeg' | 'webp' | 'bmp' | 'gif' | null}
 */
export function sniffNativeImageFormat(buffer) {
    if (!buffer || buffer.length < 4) {
        return null;
    }
    if (
        buffer.length >= 8
        && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47
        && buffer[4] === 0x0D && buffer[5] === 0x0A && buffer[6] === 0x1A && buffer[7] === 0x0A
    ) {
        return 'png';
    }
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
        return 'jpeg';
    }
    if (
        buffer.length >= 12
        && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
        && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
    ) {
        return 'webp';
    }
    if (
        buffer.length >= 6
        && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
        && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
    ) {
        return 'gif';
    }
    if (buffer[0] === 0x42 && buffer[1] === 0x4D) {
        return 'bmp';
    }
    return null;
}

/**
 * Returns true when `format` is natively decoded by `native-core/src/image`.
 * @param {string | null | undefined} format
 * @returns {boolean}
 */
export function isNativeDecodeFormat(format) {
    return typeof format === 'string' && NATIVE_DECODE_FORMATS.has(format.toLowerCase());
}
