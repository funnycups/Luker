// SPDX-License-Identifier: AGPL-3.0-or-later

function normalizeImageMime(mime) {
    const lower = String(mime || '').trim().toLowerCase();
    return lower === 'image/jpg' ? 'image/jpeg' : lower;
}

function normalizeImageUrl(url) {
    return String(url || '').trim().replace(/^\/+/, '');
}

/**
 * Replaces saved non-thought inline base64 image payloads in Gemini
 * `native_parts` with lightweight `{ inlineDataRef: { mimeType, url } }`
 * references while preserving `thoughtSignature` and all sibling properties.
 *
 * @param {object[] | null | undefined} nativeParts
 * @param {Array<{ mimeType: string, data: string, url: string }>} savedImages
 * @returns {object[] | null | undefined}
 */
export function compactNativePartsWithSavedImages(nativeParts, savedImages) {
    if (!Array.isArray(nativeParts) || nativeParts.length === 0 || !Array.isArray(savedImages) || savedImages.length === 0) {
        return nativeParts;
    }

    const urlByKey = new Map();
    for (const item of savedImages) {
        const mime = normalizeImageMime(item?.mimeType);
        const data = String(item?.data ?? '');
        const url = String(item?.url ?? '').trim();
        if (mime && data && url) {
            urlByKey.set(`${mime}\0${data}`, { mimeType: mime, url });
        }
    }
    if (urlByKey.size === 0) {
        return nativeParts;
    }

    let changed = false;
    const next = nativeParts.map((part) => {
        if (!part || typeof part !== 'object' || part.thought) {
            return part;
        }
        const inline = (part.inlineData && typeof part.inlineData === 'object')
            ? part.inlineData
            : ((part.inline_data && typeof part.inline_data === 'object') ? part.inline_data : null);
        if (!inline) {
            return part;
        }
        const mime = normalizeImageMime(inline.mimeType ?? inline.mime_type);
        const data = String(inline.data ?? '');
        const matched = mime && data ? urlByKey.get(`${mime}\0${data}`) : null;
        if (!matched) {
            return part;
        }
        changed = true;
        const compacted = { ...part };
        delete compacted.inlineData;
        delete compacted.inline_data;
        compacted.inlineDataRef = {
            mimeType: matched.mimeType,
            url: matched.url,
        };
        return compacted;
    });

    return changed ? next : nativeParts;
}

/**
 * Checks whether `nativeParts` contains any inline image or disk-backed
 * `inlineDataRef` entry.
 *
 * @param {object[] | null | undefined} nativeParts
 * @param {{ includeThought?: boolean }} [options]
 * @returns {boolean}
 */
export function hasNativePartsInlineImage(nativeParts, { includeThought = false } = {}) {
    if (!Array.isArray(nativeParts) || nativeParts.length === 0) {
        return false;
    }
    return nativeParts.some((part) => {
        if (!part || typeof part !== 'object') return false;
        if (!includeThought && part.thought) return false;
        return Boolean(part.inlineData || part.inline_data || part.inlineDataRef);
    });
}

/**
 * Checks whether an attached image (by disk URL or raw data URL) matches a
 * non-thought image part in `nativeParts` so callers can skip lossy canvas
 * recompression and preserve exact bytes for Gemini replay.
 *
 * @param {object[] | null | undefined} nativeParts
 * @param {{ url?: string, dataUrl?: string }} [image]
 * @returns {boolean}
 */
export function matchesNativePartsImageRef(nativeParts, { url = '', dataUrl = '' } = {}) {
    if (!Array.isArray(nativeParts) || nativeParts.length === 0) {
        return false;
    }
    const normalizedUrl = normalizeImageUrl(url);
    const dataMatch = dataUrl ? /^data:([^;]+);base64,(.*)$/s.exec(String(dataUrl)) : null;
    const rawMime = dataMatch ? normalizeImageMime(dataMatch[1]) : '';
    const rawData = dataMatch ? dataMatch[2] : '';

    return nativeParts.some((part) => {
        if (!part || typeof part !== 'object' || part.thought) {
            return false;
        }
        if (normalizedUrl && part.inlineDataRef && typeof part.inlineDataRef === 'object') {
            if (normalizeImageUrl(part.inlineDataRef.url) === normalizedUrl) {
                return true;
            }
        }
        if (rawMime && rawData) {
            const inline = part.inlineData ?? part.inline_data;
            if (inline && typeof inline === 'object') {
                return normalizeImageMime(inline.mimeType ?? inline.mime_type) === rawMime
                    && String(inline.data ?? '') === rawData;
            }
        }
        return false;
    });
}
