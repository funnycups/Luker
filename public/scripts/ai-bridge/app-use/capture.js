// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-frontend DOM-to-Canvas screenshot rasterizer for `wb_app_capture`.
 *
 * Design invariants:
 * - Pure in-memory canvas drawing with no dynamic asset URL resolution so
 *   Rollup/Webpack lazy chunks stay self-contained across bundled deployments.
 * - Caps the longest output edge at 1280px JPEG (quality 0.85) and uploads via
 *   `uploadChatAttachments`, returning a lightweight attachment reference.
 * - Composites accessible same-origin iframes and gray-masks cross-origin
 *   frames/images rather than letting canvas taint break export.
 * - Optionally draws red `ref` bounding boxes when `marks: true`.
 */

import { uploadChatAttachments } from '../../lib/chat-attachments-store.js';
import { getActiveSnapshotRefs, getElementByRef, takeAppSnapshot } from './snapshot.js';

// downstream-limit(transport): cap screenshot longest edge to 1280px to fit multimodal LLM vision tile limits and attachment bandwidth
const CAPTURE_EDGE_LIMIT = 1280;
const CAPTURE_JPEG_QUALITY = 0.85;

function resolveCaptureTarget({ ref = null, selector = null, root = null } = {}) {
    if (typeof document === 'undefined') {
        return { error: 'DOM is unavailable in this environment.', code: 'no_dom' };
    }

    if (ref) {
        const el = getElementByRef(ref);
        if (!el) return { error: `Element ref "${ref}" not found or expired.`, code: 'ref_not_found' };
        return { element: el };
    }

    if (selector) {
        let scope = document;
        if (root) {
            const rootEl = typeof root === 'string'
                ? (getElementByRef(root) || document.querySelector(root))
                : root;
            if (!rootEl) return { error: `Root "${String(root)}" not found.`, code: 'root_not_found' };
            scope = rootEl.tagName === 'IFRAME' ? (rootEl.contentDocument || document) : rootEl;
        }
        const el = scope.querySelector?.(selector);
        if (!el) return { error: `Selector "${selector}" matched no element.`, code: 'element_not_found' };
        return { element: el };
    }

    if (root) {
        const rootEl = typeof root === 'string'
            ? (getElementByRef(root) || document.querySelector(root))
            : root;
        if (!rootEl) return { error: `Root "${String(root)}" not found.`, code: 'root_not_found' };
        return { element: rootEl };
    }

    return { element: document.documentElement || document.body };
}

function getSafeStyle(el) {
    const view = el?.ownerDocument?.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
        try {
            return view.getComputedStyle(el);
        } catch {
            return null;
        }
    }
    return null;
}

function isOpaqueColor(color) {
    if (!color) return false;
    const normalized = String(color).trim().toLowerCase();
    return normalized !== 'transparent' && normalized !== 'rgba(0, 0, 0, 0)';
}

function isSameOriginUrl(url, doc) {
    if (!url) return true;
    const raw = String(url).trim();
    if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('/')) {
        return true;
    }
    try {
        const base = doc?.location?.href || globalThis.location?.href || 'http://localhost/';
        const parsed = new URL(raw, base);
        const currentOrigin = new URL(base).origin;
        return parsed.origin === currentOrigin;
    } catch {
        return false;
    }
}

function drawGrayMask(ctx, x, y, w, h, label) {
    ctx.save();
    ctx.fillStyle = '#3f3f46';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = '#71717a';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
    if (w >= 48 && h >= 18) {
        ctx.fillStyle = '#e4e4e7';
        ctx.font = '11px sans-serif';
        ctx.fillText(label, x + 6, y + 14);
    }
    ctx.restore();
}

function rasterizeDomSubtree(ctx, rootEl, originX, originY, viewportW, viewportH, stats) {
    const walk = (el, offsetX, offsetY) => {
        if (!el || el.nodeType !== 1) return;
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;

        const style = getSafeStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden' || (style.opacity !== '' && Number(style.opacity) === 0))) {
            return;
        }

        const rect = typeof el.getBoundingClientRect === 'function'
            ? el.getBoundingClientRect()
            : { left: 0, top: 0, width: 0, height: 0 };
        const x = rect.left + offsetX - originX;
        const y = rect.top + offsetY - originY;
        const w = rect.width;
        const h = rect.height;

        if (w > 0 && h > 0 && x + w >= 0 && y + h >= 0 && x <= viewportW && y <= viewportH) {
            stats.drawnElements += 1;

            // Background fill
            if (style && isOpaqueColor(style.backgroundColor)) {
                ctx.fillStyle = style.backgroundColor;
                ctx.fillRect(x, y, w, h);
            } else if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
                ctx.fillStyle = '#27272a';
                ctx.fillRect(x, y, w, h);
            }

            // Border
            const borderWidth = parseFloat(style?.borderTopWidth || '0') || 0;
            if (borderWidth > 0 && isOpaqueColor(style?.borderTopColor)) {
                ctx.strokeStyle = style.borderTopColor;
                ctx.lineWidth = borderWidth;
                ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
            } else if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
                ctx.strokeStyle = '#52525b';
                ctx.lineWidth = 1;
                ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
            }

            // Image handling (cross-origin images are gray-masked to prevent canvas taint)
            if (tag === 'IMG') {
                const src = el.currentSrc || el.getAttribute('src') || '';
                if (el.complete && el.naturalWidth > 0 && isSameOriginUrl(src, el.ownerDocument)) {
                    try {
                        ctx.drawImage(el, x, y, w, h);
                    } catch {
                        drawGrayMask(ctx, x, y, w, h, 'Image masked');
                        stats.maskedRegions += 1;
                    }
                } else {
                    drawGrayMask(ctx, x, y, w, h, 'Cross-origin image');
                    stats.maskedRegions += 1;
                }
                return;
            }

            // Iframe handling: composite same-origin content, gray-mask cross-origin frames
            if (tag === 'IFRAME') {
                let frameBody = null;
                try {
                    frameBody = el.contentDocument?.body || null;
                } catch {
                    frameBody = null;
                }
                if (frameBody) {
                    ctx.save();
                    ctx.beginPath();
                    ctx.rect(x, y, w, h);
                    ctx.clip();
                    walk(frameBody, offsetX + rect.left, offsetY + rect.top);
                    ctx.restore();
                } else {
                    drawGrayMask(ctx, x, y, w, h, 'Cross-origin frame');
                    stats.maskedRegions += 1;
                }
                return;
            }

            // Direct text or control value
            let label = '';
            if (tag === 'INPUT') {
                const type = String(el.getAttribute('type') || 'text').toLowerCase();
                label = type === 'password' ? (el.value ? '••••••••' : '') : String(el.value || el.placeholder || '');
            } else if (tag === 'TEXTAREA') {
                label = String(el.value || el.placeholder || '');
            } else if (tag === 'SELECT') {
                label = String(el.selectedOptions?.[0]?.textContent || el.value || '');
            } else {
                for (const child of el.childNodes || []) {
                    if (child.nodeType === 3 && child.nodeValue) {
                        label += child.nodeValue;
                    }
                }
            }
            const cleanText = label.replace(/\s+/g, ' ').trim();
            if (cleanText) {
                const fontSize = parseFloat(style?.fontSize || '13') || 13;
                ctx.save();
                ctx.beginPath();
                ctx.rect(x, y, w, h);
                ctx.clip();
                ctx.fillStyle = (style && isOpaqueColor(style.color)) ? style.color : '#f4f4f5';
                ctx.font = `${fontSize}px ${style?.fontFamily || 'sans-serif'}`;
                ctx.fillText(cleanText, x + 4, y + Math.min(h - 2, fontSize + 3));
                ctx.restore();
            }
        }

        for (const child of el.children || []) {
            walk(child, offsetX, offsetY);
        }
    };

    walk(rootEl, 0, 0);
}

function drawRefMarks(ctx, originX, originY, viewportW, viewportH) {
    let refs = getActiveSnapshotRefs();
    if (refs.length === 0) {
        takeAppSnapshot();
        refs = getActiveSnapshotRefs();
    }
    let drawnMarks = 0;
    for (const { ref, element } of refs) {
        if (typeof element.getBoundingClientRect !== 'function') continue;
        const rect = element.getBoundingClientRect();
        const x = rect.left - originX;
        const y = rect.top - originY;
        const w = rect.width;
        const h = rect.height;
        if (w <= 0 || h <= 0 || x + w < 0 || y + h < 0 || x > viewportW || y > viewportH) {
            continue;
        }
        ctx.save();
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
        ctx.strokeRect(x, y, w, h);

        const tagText = ref;
        ctx.font = 'bold 11px monospace';
        const textW = ctx.measureText ? ctx.measureText(tagText).width : tagText.length * 7;
        const badgeW = textW + 8;
        const badgeH = 16;
        const badgeY = Math.max(0, y - badgeH);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(x, badgeY, badgeW, badgeH);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(tagText, x + 4, badgeY + 12);
        ctx.restore();
        drawnMarks += 1;
    }
    return drawnMarks;
}

function canvasToJpegBlob(canvas) {
    return new Promise((resolve, reject) => {
        if (typeof canvas.toBlob === 'function') {
            canvas.toBlob(
                (blob) => {
                    if (blob) resolve(blob);
                    else reject(new Error('Canvas JPEG encoding returned null.'));
                },
                'image/jpeg',
                CAPTURE_JPEG_QUALITY,
            );
            return;
        }
        reject(new Error('Canvas.toBlob is unavailable in this environment.'));
    });
}

/**
 * Captures the visible viewport or targeted element to a 1280px-capped JPEG
 * via pure-frontend DOM rasterization and persists it through
 * `uploadChatAttachments`.
 *
 * @param {{ ref?: string | null, selector?: string | null, root?: string | Element | null, marks?: boolean }} [params]
 * @param {{
 *   signal?: AbortSignal | null,
 *   createCanvas?: (w: number, h: number) => HTMLCanvasElement,
 *   uploadAttachments?: typeof uploadChatAttachments,
 *   context?: object | null,
 * }} [deps]
 */
export async function captureAppScreenshot(
    { ref = null, selector = null, root = null, marks = false } = {},
    deps = {},
) {
    if (deps.signal?.aborted) {
        return { ok: false, code: 'aborted', error: 'Capture cancelled.' };
    }

    const resolved = resolveCaptureTarget({ ref, selector, root });
    if (resolved.error) {
        return { ok: false, code: resolved.code, error: resolved.error };
    }
    const targetEl = resolved.element;

    const isWholeViewport = targetEl === document.documentElement || targetEl === document.body;
    const rawRect = isWholeViewport
        ? {
            left: 0,
            top: 0,
            width: Math.max(1, Number(globalThis.innerWidth) || 1280),
            height: Math.max(1, Number(globalThis.innerHeight) || 720),
        }
        : targetEl.getBoundingClientRect();

    const srcW = Math.max(1, Math.round(rawRect.width || 320));
    const srcH = Math.max(1, Math.round(rawRect.height || 240));
    const longest = Math.max(srcW, srcH);
    const scale = longest > CAPTURE_EDGE_LIMIT ? (CAPTURE_EDGE_LIMIT / longest) : 1;
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));

    const makeCanvas = typeof deps.createCanvas === 'function'
        ? deps.createCanvas
        : (w, h) => {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            return c;
        };

    const canvas = makeCanvas(outW, outH);
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) {
        return { ok: false, code: 'canvas_unavailable', error: 'Failed to acquire 2D canvas context for capture.' };
    }

    ctx2d.save();
    ctx2d.fillStyle = '#18181b';
    ctx2d.fillRect(0, 0, outW, outH);
    if (scale !== 1) {
        ctx2d.scale(scale, scale);
    }

    const stats = { drawnElements: 0, maskedRegions: 0 };
    rasterizeDomSubtree(ctx2d, targetEl, rawRect.left, rawRect.top, srcW, srcH, stats);

    let drawnMarks = 0;
    if (marks) {
        drawnMarks = drawRefMarks(ctx2d, rawRect.left, rawRect.top, srcW, srcH);
    }
    ctx2d.restore();

    const blob = await canvasToJpegBlob(canvas);
    const fileName = `app-capture-${Date.now()}.jpg`;
    const file = typeof File === 'function'
        ? new File([blob], fileName, { type: 'image/jpeg' })
        : Object.assign(blob, { name: fileName });

    const uploadFn = typeof deps.uploadAttachments === 'function'
        ? deps.uploadAttachments
        : uploadChatAttachments;
    const lukerCtx = deps.context ?? globalThis.Luker?.getContext?.() ?? null;
    const uploaded = await uploadFn(lukerCtx, [file], { signal: deps.signal || null });
    const first = Array.isArray(uploaded) ? uploaded[0] : null;
    if (!first?.path) {
        return { ok: false, code: 'upload_failed', error: 'Screenshot upload returned no attachment path.' };
    }

    const summary = `Captured ${outW}x${outH} JPEG (${stats.drawnElements} elements${marks ? `, ${drawnMarks} ref marks` : ''}${stats.maskedRegions ? `, ${stats.maskedRegions} masked regions` : ''}).`;
    return {
        ok: true,
        width: outW,
        height: outH,
        summary,
        attachment: {
            path: first.path,
            mimeType: 'image/jpeg',
            name: first.name || fileName,
        },
    };
}
