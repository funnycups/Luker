// SPDX-License-Identifier: AGPL-3.0-or-later

export const SUPPORTED_ASPECT_RATIOS = Object.freeze([
    '1:1',
    '2:3',
    '3:2',
    '3:4',
    '4:3',
    '9:16',
    '16:9',
]);

export function parseAspectRatio(aspectRatio) {
    const text = String(aspectRatio ?? '').trim();
    const match = /^(0\.\d+|[1-9]\d*(?:\.\d+)?):(0\.\d+|[1-9]\d*(?:\.\d+)?)$/.exec(text);
    const w = match ? Number(match[1]) : NaN;
    const h = match ? Number(match[2]) : NaN;
    if (!match || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        const error = new Error(`Invalid aspect ratio "${aspectRatio}"; expected "<w>:<h>" such as "2:3" or "16:9".`);
        error.code = 'invalid_aspect_ratio';
        throw error;
    }
    return { w, h, normalized: `${match[1]}:${match[2]}` };
}

function alignDimension(value, align) {
    const step = Math.max(1, Math.round(Number(align) || 64));
    return Math.max(step, Math.round(value / step) * step);
}

/**
 * Picks the closest aspect ratio from `supportedRatios` using symmetric log-ratio distance.
 * Accepts either a "<w>:<h>" string or a positive numeric ratio `width / height`.
 */
export function pickClosestAspectRatio(targetRatio, supportedRatios = SUPPORTED_ASPECT_RATIOS) {
    const list = Array.isArray(supportedRatios) && supportedRatios.length > 0
        ? supportedRatios
        : SUPPORTED_ASPECT_RATIOS;

    let numericTarget;
    if (typeof targetRatio === 'number') {
        if (!Number.isFinite(targetRatio) || targetRatio <= 0) {
            return list[0];
        }
        numericTarget = targetRatio;
    } else {
        const trimmed = String(targetRatio ?? '').trim();
        if (!trimmed) return list[0];
        if (list.includes(trimmed)) return trimmed;
        const parsed = parseAspectRatio(trimmed);
        numericTarget = parsed.w / parsed.h;
    }

    const targetLog = Math.log(numericTarget);
    let best = list[0];
    let bestDist = Infinity;
    for (const candidate of list) {
        const { w, h } = parseAspectRatio(candidate);
        const dist = Math.abs(Math.log(w / h) - targetLog);
        if (dist < bestDist) {
            bestDist = dist;
            best = candidate;
        }
    }
    return best;
}

/**
 * Proportionally scales `(width, height)` into backend bounds `{ minSide, maxSide, align, maxPixels }`
 * without distorting aspect ratio via independent single-axis clamping.
 */
export function fitDimensionsToBounds(width, height, bounds = {}) {
    const step = Math.max(1, Math.round(Number(bounds?.align) || 64));
    const minSideRaw = Number(bounds?.minSide);
    const maxSideRaw = Number(bounds?.maxSide);
    const maxPixelsRaw = Number(bounds?.maxPixels);

    const minSide = Number.isFinite(minSideRaw) && minSideRaw > 0
        ? Math.max(step, Math.ceil(minSideRaw / step) * step)
        : step;
    const maxSide = Number.isFinite(maxSideRaw) && maxSideRaw > 0
        ? Math.max(minSide, Math.floor(maxSideRaw / step) * step)
        : Math.max(minSide, 2048);
    const maxPixels = Number.isFinite(maxPixelsRaw) && maxPixelsRaw > 0 ? maxPixelsRaw : null;

    const parsedW = Number(width);
    const parsedH = Number(height);
    const rawW = Number.isFinite(parsedW) && parsedW > 0 ? parsedW : 1024;
    const rawH = Number.isFinite(parsedH) && parsedH > 0 ? parsedH : 1024;
    const targetRatio = rawW / rawH;

    let scale = 1;

    if (maxPixels !== null && (rawW * rawH) > maxPixels) {
        scale = Math.min(scale, Math.sqrt(maxPixels / (rawW * rawH)));
    }

    const largestAfter = Math.max(rawW, rawH) * scale;
    if (largestAfter > maxSide) {
        scale = Math.min(scale, maxSide / Math.max(rawW, rawH));
    }

    const smallestAfter = Math.min(rawW, rawH) * scale;
    if (smallestAfter < minSide) {
        let upScale = minSide / Math.min(rawW, rawH);
        const maxAllowedBySide = maxSide / Math.max(rawW, rawH);
        upScale = Math.min(upScale, maxAllowedBySide);
        if (maxPixels !== null) {
            upScale = Math.min(upScale, Math.sqrt(maxPixels / (rawW * rawH)));
        }
        if (upScale > scale) {
            scale = upScale;
        }
    }

    const clampAligned = (v) => Math.min(maxSide, Math.max(minSide, Math.round(v / step) * step));
    let nextW = clampAligned(rawW * scale);
    let nextH = clampAligned(rawH * scale);

    if (maxPixels !== null) {
        while ((nextW * nextH) > maxPixels && (nextW > minSide || nextH > minSide)) {
            const canDecW = nextW - step >= minSide;
            const canDecH = nextH - step >= minSide;
            if (canDecW && canDecH) {
                if (nextW === nextH && Math.abs(targetRatio - 1) < 1e-6) {
                    nextW -= step;
                    nextH -= step;
                } else {
                    const errW = Math.abs(Math.log(((nextW - step) / nextH) / targetRatio));
                    const errH = Math.abs(Math.log((nextW / (nextH - step)) / targetRatio));
                    if (errW <= errH) {
                        nextW -= step;
                    } else {
                        nextH -= step;
                    }
                }
            } else if (canDecW) {
                nextW -= step;
            } else {
                nextH -= step;
            }
        }
    }

    const constrained = nextW !== Math.round(rawW) || nextH !== Math.round(rawH);
    return {
        width: nextW,
        height: nextH,
        constrained,
    };
}

/**
 * Resolves width and height from an optional aspectRatio while preserving approximate pixel area.
 */
export function resolveAspectRatioDimensions({
    aspectRatio = '',
    width = 1024,
    height = 1024,
    targetArea = null,
    align = 64,
    bounds = null,
    supportedAspectRatios = null,
    novelOpusFree = false,
} = {}) {
    const step = Math.max(1, Math.round(Number(bounds?.align ?? align) || 64));
    const parsedW = Number(width);
    const parsedH = Number(height);
    const baseWidth = Number.isFinite(parsedW) && parsedW > 0 ? Math.max(64, Math.round(parsedW)) : 1024;
    const baseHeight = Number.isFinite(parsedH) && parsedH > 0 ? Math.max(64, Math.round(parsedH)) : 1024;
    const trimmed = String(aspectRatio ?? '').trim();
    if (!trimmed) {
        const inferredRatio = `${baseWidth}:${baseHeight}`;
        if (bounds) {
            const fitted = fitDimensionsToBounds(baseWidth, baseHeight, bounds);
            return { ...fitted, aspectRatio: inferredRatio };
        }
        return { width: baseWidth, height: baseHeight, aspectRatio: inferredRatio, constrained: false };
    }

    const effectiveRatioStr = Array.isArray(supportedAspectRatios) && supportedAspectRatios.length > 0
        ? pickClosestAspectRatio(trimmed, supportedAspectRatios)
        : trimmed;
    const { w, h, normalized } = parseAspectRatio(effectiveRatioStr);
    const ratio = w / h;

    if (novelOpusFree) {
        if (Math.abs(ratio - 1) <= 0.08) {
            return { width: 1024, height: 1024, aspectRatio: normalized, constrained: false };
        }
        if (ratio < 1) {
            return { width: 832, height: 1216, aspectRatio: normalized, constrained: false };
        }
        return { width: 1216, height: 832, aspectRatio: normalized, constrained: false };
    }

    const explicitArea = Number(targetArea);
    const area = Number.isFinite(explicitArea) && explicitArea > 0
        ? explicitArea
        : (baseWidth * baseHeight);
    const rawWidth = Math.sqrt(area * ratio);
    const rawHeight = Math.sqrt(area / ratio);

    if (bounds) {
        const unboundedW = alignDimension(rawWidth, step);
        const unboundedH = alignDimension(rawHeight, step);
        const fitted = fitDimensionsToBounds(rawWidth, rawHeight, { ...bounds, align: step });
        return {
            width: fitted.width,
            height: fitted.height,
            aspectRatio: normalized,
            constrained: fitted.width !== unboundedW || fitted.height !== unboundedH,
        };
    }

    return {
        width: alignDimension(rawWidth, step),
        height: alignDimension(rawHeight, step),
        aspectRatio: normalized,
        constrained: false,
    };
}
