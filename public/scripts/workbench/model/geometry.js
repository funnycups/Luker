// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure helpers for the floating window's box: defaults, clamping to the
// viewport, and persistence shape. No DOM here (unit-tested).

export const MIN_W = 560;
export const MIN_H = 380;
export const MIN_COMPACT_W = 280;
export const MIN_COMPACT_H = 260;
export const COMPACT_MAX_WIDTH = 640; // viewport width; at or below this the window uses compact floating layout
export const COMPACT_QUERY = `(max-width: ${COMPACT_MAX_WIDTH}px)`;

/** Default box: centred, up to 960×640, leaving room around it. */
export function defaultBox(vw, vh) {
    const width = Math.min(960, Math.max(MIN_W, vw - 64)); // cap-ok: viewport hardware default window size
    const height = Math.min(640, Math.max(MIN_H, vh - 96)); // cap-ok: viewport hardware default window size
    return { left: Math.round((vw - width) / 2), top: Math.round(Math.max(16, (vh - height) / 2)), width, height };
}

/**
 * Keeps a box usable inside the viewport: never smaller than the minimum
 * (unless the viewport itself is smaller), never larger than the viewport,
 * and the title bar always reachable (at least 120px of it on screen).
 */
export function clampBox(box, vw, vh) {
    const width = Math.round(Math.min(Math.max(Number(box?.width) || 0, Math.min(MIN_W, vw)), vw));
    const height = Math.round(Math.min(Math.max(Number(box?.height) || 0, Math.min(MIN_H, vh)), vh));
    const keep = Math.min(120, width); // cap-ok: viewport hardware grab-handle minimum width
    const left = Math.round(Math.min(Math.max(Number(box?.left) || 0, keep - width), vw - keep));
    const top = Math.round(Math.min(Math.max(Number(box?.top) || 0, 0), vh - 46));
    return { left, top, width, height };
}

/** Maximised box: the viewport with a small margin. */
export function maxBox(vw, vh) {
    const m = 10;
    return { left: m, top: m, width: Math.max(0, vw - m * 2), height: Math.max(0, vh - m * 2) };
}

/** Phone floating window default box: centred with breathing margin, expanding to fit short IME viewports. */
export function compactDefaultBox(vw, vh) {
    const width = Math.max(Math.min(MIN_COMPACT_W, vw), vw - 24);
    const shortViewport = vh <= 540; // cap-ok: viewport hardware threshold where mobile IME or landscape leaves no room for floating margins
    const height = shortViewport
        ? Math.min(520, vh) // cap-ok: viewport hardware default compact floating window size
        : Math.min(520, Math.max(Math.min(MIN_COMPACT_H, vh), Math.round(vh * 0.62))); // cap-ok: viewport hardware default compact floating window size
    return {
        left: Math.round((vw - width) / 2),
        top: shortViewport ? Math.max(0, Math.round((vh - height) / 2)) : Math.round(Math.max(16, (vh - height) * 0.42)),
        width,
        height,
    };
}

/**
 * Keeps a compact mobile floating box fully inside the visible viewport so its
 * bottom content and resize controls never slip off-screen.
 */
export function clampCompactBox(box, vw, vh) {
    const minW = Math.min(MIN_COMPACT_W, vw);
    const minH = Math.min(MIN_COMPACT_H, vh);
    const width = Math.round(Math.min(Math.max(Number(box?.width) || 0, minW), vw));
    const height = Math.round(Math.min(Math.max(Number(box?.height) || 0, minH), vh));
    const left = Math.round(Math.min(Math.max(Number(box?.left) || 0, 0), Math.max(0, vw - width)));
    const top = Math.round(Math.min(Math.max(Number(box?.top) || 0, 0), Math.max(0, vh - height)));
    return { left, top, width, height };
}

/** Where the entry pill sits by default (bottom-right, above Luker's input bar on phones). */
export function pillPos(vw, vh, compact) {
    return compact ? { right: 12, bottom: 96 } : { right: 18, bottom: 18 };
}

/** Keeps a dragged pill on screen (offsets from the right / bottom edges). */
export function clampPill(pos, vw, vh, size = { width: 200, height: 42 }) {
    const pillW = Number(size?.width) > 0 ? Number(size.width) : 200;
    const pillH = Number(size?.height) > 0 ? Number(size.height) : 42;
    const right = Math.round(Math.min(Math.max(Number(pos?.right) || 0, 4), Math.max(4, vw - Math.min(pillW, vw) - 4)));
    const bottom = Math.round(Math.min(Math.max(Number(pos?.bottom) || 0, 4), Math.max(4, vh - Math.min(pillH, vh) - 4)));
    return { right, bottom };
}

export function isCompactWidth(vw) {
    return vw <= COMPACT_MAX_WIDTH;
}

/** Reads a saved box; returns null if missing or malformed. */
export function parseSavedBox(value) {
    if (!value || typeof value !== 'object') return null;
    const keys = ['left', 'top', 'width', 'height'];
    if (!keys.every(k => Number.isFinite(Number(value[k])))) return null;
    return Object.fromEntries(keys.map(k => [k, Math.round(Number(value[k]))]));
}
