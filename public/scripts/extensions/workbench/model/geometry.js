// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure helpers for the floating window's box: defaults, clamping to the
// viewport, and persistence shape. No DOM here (unit-tested).

export const MIN_W = 560;
export const MIN_H = 380;
export const MIN_COMPACT_W = 280;
export const MIN_COMPACT_H = 260;
export const COMPACT_MAX_WIDTH = 640; // viewport width; at or below this the window uses compact sheet layout
export const COMPACT_QUERY = `(max-width: ${COMPACT_MAX_WIDTH}px)`;
export const PILL_EDGE_MARGIN = 8;

const clamp01 = (n) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 1));

/** Default box: centred, up to 960×640, leaving room around it. */
export function defaultBox(vw, vh) {
    // downstream-limit(ui-layout): default desktop floating window width caps at 960px to preserve chat viewport readability
    const width = Math.min(960, Math.max(MIN_W, vw - 64));
    // downstream-limit(ui-layout): default desktop floating window height caps at 640px to stay within laptop viewport
    const height = Math.min(640, Math.max(MIN_H, vh - 96));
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
    // downstream-limit(ui-layout): keep at least 120px (or full narrow window width) of title bar inside viewport so drag handle stays reachable
    const keep = Math.min(120, width);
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
    const shortViewport = vh <= 540; // viewport hardware threshold where mobile IME or landscape leaves no room for floating margins
    const height = shortViewport
        ? Math.min(520, vh) // downstream-limit(ui-layout): compact mobile floating sheet height caps at 520px to leave room for on-screen keyboard
        : Math.min(520, Math.max(Math.min(MIN_COMPACT_H, vh), Math.round(vh * 0.62))); // downstream-limit(ui-layout): compact mobile floating sheet height caps at 520px so underlying chat stays visible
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
    const safeVw = Number.isFinite(Number(vw)) && Number(vw) > 0 ? Number(vw) : 0;
    const safeVh = Number.isFinite(Number(vh)) && Number(vh) > 0 ? Number(vh) : 0;
    const rawW = Number(size?.width);
    const rawH = Number(size?.height);
    const pillW = Number.isFinite(rawW) && rawW > 0 ? rawW : 200;
    const pillH = Number.isFinite(rawH) && rawH > 0 ? rawH : 42;
    const rawRight = Number(pos?.right);
    const rawBottom = Number(pos?.bottom);
    const safeRight = Number.isFinite(rawRight) ? rawRight : 0;
    const safeBottom = Number.isFinite(rawBottom) ? rawBottom : 0;
    const right = Math.round(Math.min(Math.max(safeRight, 4), Math.max(4, safeVw - Math.min(pillW, safeVw) - 4)));
    const bottom = Math.round(Math.min(Math.max(safeBottom, 4), Math.max(4, safeVh - Math.min(pillH, safeVh) - 4)));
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

/**
 * 规范化悬浮球停靠锚点 `{ side: 'left' | 'right', yRatio: 0..1 }`，
 * 同时无缝迁移旧版像素坐标 `{ right, bottom }`，防止换屏/旋屏丢失位置。
 */
export function normalizePillAnchor(raw, vw, vh, compact = false, size = { width: 120, height: 42 }) {
    const w = Math.min(Math.max(Number(size?.width) || 120, 44), Math.max(44, vw));
    const h = Math.min(Math.max(Number(size?.height) || 42, 36), Math.max(36, vh));
    const minY = PILL_EDGE_MARGIN;
    const maxY = Math.max(minY, vh - h - PILL_EDGE_MARGIN);
    const spanY = Math.max(1, maxY - minY);

    if (raw && (raw.side === 'left' || raw.side === 'right') && Number.isFinite(Number(raw.yRatio))) {
        return { side: raw.side, yRatio: clamp01(Number(raw.yRatio)) };
    }
    if (raw && Number.isFinite(Number(raw.right)) && Number.isFinite(Number(raw.bottom))) {
        const legacyX = vw - Number(raw.right) - w;
        const legacyY = vh - Number(raw.bottom) - h;
        const side = (legacyX + w / 2) < vw / 2 ? 'left' : 'right';
        return { side, yRatio: clamp01((legacyY - minY) / spanY) };
    }
    const def = pillPos(vw, vh, compact);
    const defY = vh - def.bottom - h;
    return { side: 'right', yRatio: clamp01((defY - minY) / spanY) };
}

/** 将归一化停靠锚点 `{ side, yRatio }` 解析为视口安全范围内的绝对像素坐标 `(x, y)`。 */
export function resolvePillCoords(anchor, vw, vh, size = { width: 120, height: 42 }) {
    const w = Math.min(Math.max(Number(size?.width) || 120, 44), Math.max(44, vw));
    const h = Math.min(Math.max(Number(size?.height) || 42, 36), Math.max(36, vh));
    const minY = PILL_EDGE_MARGIN;
    const maxY = Math.max(minY, vh - h - PILL_EDGE_MARGIN);
    const yRatio = clamp01(anchor?.yRatio ?? 1);
    const y = Math.round(minY + yRatio * (maxY - minY));
    const side = anchor?.side === 'left' ? 'left' : 'right';
    const x = side === 'left'
        ? PILL_EDGE_MARGIN
        : Math.max(PILL_EDGE_MARGIN, Math.round(vw - w - PILL_EDGE_MARGIN));
    return { x, y, side, yRatio };
}

/** 拖拽松手后按屏幕中线自动弹性吸附左/右边，返回吸附后的坐标与可持久化锚点。 */
export function snapPillToEdge(x, y, vw, vh, size = { width: 120, height: 42 }) {
    const w = Math.min(Math.max(Number(size?.width) || 120, 44), Math.max(44, vw));
    const h = Math.min(Math.max(Number(size?.height) || 42, 36), Math.max(36, vh));
    const minY = PILL_EDGE_MARGIN;
    const maxY = Math.max(minY, vh - h - PILL_EDGE_MARGIN);
    const clampedY = Math.round(Math.min(Math.max(Number(y) || 0, minY), maxY));
    const side = ((Number(x) || 0) + w / 2) < vw / 2 ? 'left' : 'right';
    const yRatio = maxY > minY ? Number(((clampedY - minY) / (maxY - minY)).toFixed(4)) : 1;
    const snappedX = side === 'left'
        ? PILL_EDGE_MARGIN
        : Math.max(PILL_EDGE_MARGIN, Math.round(vw - w - PILL_EDGE_MARGIN));
    return { side, yRatio, x: snappedX, y: clampedY };
}

/** 手机窄屏底部抽屉（Bottom Sheet）盒模型：贴底满宽展开，支持用户调高与全屏态。 */
export function mobileSheetBox(vw, vh, savedBox = null, maximised = false) {
    const width = Math.max(0, Math.round(vw));
    if (maximised) {
        const top = Math.min(10, Math.max(0, Math.round(vh - MIN_COMPACT_H)));
        return { left: 0, top, width, height: Math.max(0, Math.round(vh - top)) };
    }
    const minH = Math.min(MIN_COMPACT_H, vh);
    const preferredH = savedBox && Number.isFinite(Number(savedBox.height))
        ? Number(savedBox.height)
        : compactDefaultBox(vw, vh).height;
    const height = Math.round(Math.min(Math.max(preferredH, minH), vh));
    const top = Math.max(0, Math.round(vh - height));
    return { left: 0, top, width, height };
}
