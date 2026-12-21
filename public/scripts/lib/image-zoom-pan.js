// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Shared pinch-zoom, wheel-zoom, drag-pan, and click-toggle controller for
// in-page image viewers. Operates via CSS transforms on a fit-to-stage <img>
// so zoom stays continuous across mobile touchscreens and desktop pointers.

const MIN_SCALE = 1;
const ZOOM_EPSILON = 1.005;
const SNAP_TO_FIT_SCALE = 1.02;
const BASE_ZOOM_RANGE = 4;
const DEFAULT_TOGGLE_SCALE = 2;
const DRAG_THRESHOLD_PX = 6;
const GESTURE_CLICK_GUARD_MS = 350;
// downstream-limit(hardware): Chromium mobile WebView drops composited paint
// layers whose rasterized edge crosses ~8192 px per axis.
const GPU_TEXTURE_EDGE_PX = 8192;
const WHEEL_MOUSE_SENSITIVITY = 0.0022;
const WHEEL_PINCH_SENSITIVITY = 0.01;

function clampValue(value, min, max) {
    if (!Number.isFinite(value)) return min;
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function getTouchDistance(t0, t1) {
    return Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
}

function getTouchMidpoint(t0, t1) {
    return {
        x: (t0.clientX + t1.clientX) / 2,
        y: (t0.clientY + t1.clientY) / 2,
    };
}

function isInteractiveControl(target, stageEl, imgEl) {
    if (!(target instanceof Element) || target === imgEl || target === stageEl) {
        return false;
    }
    const interactive = target.closest('button, a, input, select, textarea, [role="button"]');
    return Boolean(interactive && interactive !== stageEl && interactive !== imgEl && stageEl.contains(interactive));
}

function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

/**
 * Computes the unscaled fitted dimensions of `imgEl` inside `stageEl`.
 * Uses layout `clientWidth`/`clientHeight` (unaffected by CSS transform),
 * falling back to `getBoundingClientRect()` divided by current scale.
 *
 * @param {HTMLElement} imgEl
 * @param {number} currentScale
 * @returns {{ width: number, height: number }}
 */
function measureBaseImageSize(imgEl, currentScale) {
    const layoutW = Number(imgEl.clientWidth) || Number(imgEl.offsetWidth) || 0;
    const layoutH = Number(imgEl.clientHeight) || Number(imgEl.offsetHeight) || 0;
    if (layoutW > 0 && layoutH > 0) {
        return { width: layoutW, height: layoutH };
    }
    if (typeof imgEl.getBoundingClientRect === 'function') {
        const rect = imgEl.getBoundingClientRect();
        const divisor = currentScale > 0 ? currentScale : 1;
        return {
            width: rect.width > 0 ? rect.width / divisor : 0,
            height: rect.height > 0 ? rect.height / divisor : 0,
        };
    }
    return { width: 0, height: 0 };
}

/**
 * Attach continuous pinch-to-zoom, wheel-zoom, drag-pan, and click-toggle
 * behavior to an image inside a viewport stage.
 *
 * @param {HTMLElement} stageEl Container element framing the image (should have `overflow: hidden`)
 * @param {HTMLImageElement} imgEl Target image element (fitted at scale 1 via CSS)
 * @param {object} [options]
 * @param {string} [options.zoomedClass='is-zoomed'] Class toggled on both `stageEl` and `imgEl` when `scale > 1`
 * @param {string} [options.panningClass='is-panning'] Class toggled while actively dragging
 * @param {boolean} [options.clickToToggle=true] Whether clicking the image toggles between fit and zoomed
 * @param {boolean} [options.stopClickPropagation=false] Whether clicks on the image stop propagating to backdrop handlers
 * @param {(state: { scale: number, tx: number, ty: number, zoomed: boolean }) => void} [options.onChange]
 * @returns {{
 *   isZoomed: () => boolean,
 *   isGestureActive: () => boolean,
 *   consumeRecentGesture: () => boolean,
 *   getScale: () => number,
 *   getState: () => { scale: number, tx: number, ty: number, zoomed: boolean },
 *   zoomTo: (targetScale: number, clientX?: number, clientY?: number) => void,
 *   zoomBy: (factor: number, clientX?: number, clientY?: number) => void,
 *   toggleZoom: (clientX?: number, clientY?: number) => void,
 *   reset: () => void,
 *   clampNow: () => void,
 *   destroy: () => void,
 * }}
 */
export function attachImageZoomPan(stageEl, imgEl, {
    zoomedClass = 'is-zoomed',
    panningClass = 'is-panning',
    clickToToggle = true,
    stopClickPropagation = false,
    onChange = null,
} = {}) {
    if (!stageEl || !imgEl) {
        throw new Error('attachImageZoomPan requires stageEl and imgEl');
    }

    const doc = stageEl.ownerDocument || globalThis.document;
    const win = doc?.defaultView || globalThis;

    let scale = MIN_SCALE;
    let tx = 0;
    let ty = 0;
    let destroyed = false;

    // Active touch/mouse gesture tracking
    let touchMode = 'none'; // 'none' | 'pinch' | 'pan'
    let pinchStartDist = 0;
    let pinchStartMid = { x: 0, y: 0 };
    let pinchStartScale = MIN_SCALE;
    let pinchStartTx = 0;
    let pinchStartTy = 0;

    let panStartX = 0;
    let panStartY = 0;
    let panStartTx = 0;
    let panStartTy = 0;
    let panMoved = false;

    let mousePanning = false;
    let suppressClickUntil = 0;
    let recentGestureUntil = 0;

    function getStageRect() {
        if (typeof stageEl.getBoundingClientRect !== 'function') {
            return { left: 0, top: 0, width: 0, height: 0 };
        }
        return stageEl.getBoundingClientRect();
    }

    function getNativeScale() {
        const base = measureBaseImageSize(imgEl, scale);
        const natW = Number(imgEl.naturalWidth) || 0;
        const natH = Number(imgEl.naturalHeight) || 0;
        if (base.width > 0 && base.height > 0 && natW > 0 && natH > 0) {
            return Math.max(natW / base.width, natH / base.height, MIN_SCALE);
        }
        return MIN_SCALE;
    }

    function getMaxScale() {
        const base = measureBaseImageSize(imgEl, scale);
        const desired = Math.max(BASE_ZOOM_RANGE, getNativeScale() * 2);
        const maxEdge = Math.max(base.width, base.height);
        if (maxEdge <= 0) {
            return desired;
        }
        const gpuLimit = Math.max(MIN_SCALE, GPU_TEXTURE_EDGE_PX / maxEdge);
        return Math.max(MIN_SCALE, Math.min(desired, gpuLimit));
    }

    function getToggleScale() {
        return clampValue(Math.max(DEFAULT_TOGGLE_SCALE, getNativeScale()), MIN_SCALE, getMaxScale());
    }

    function clampTranslation(nextScale, nextTx, nextTy) {
        if (nextScale <= ZOOM_EPSILON) {
            return { tx: 0, ty: 0 };
        }
        const stageRect = getStageRect();
        const base = measureBaseImageSize(imgEl, scale);
        if (stageRect.width <= 0 || stageRect.height <= 0 || base.width <= 0 || base.height <= 0) {
            return { tx: 0, ty: 0 };
        }
        const scaledW = base.width * nextScale;
        const scaledH = base.height * nextScale;
        const maxOffsetX = Math.max(0, (scaledW - stageRect.width) / 2);
        const maxOffsetY = Math.max(0, (scaledH - stageRect.height) / 2);
        return {
            tx: clampValue(nextTx, -maxOffsetX, maxOffsetX),
            ty: clampValue(nextTy, -maxOffsetY, maxOffsetY),
        };
    }

    function isZoomed() {
        return scale > ZOOM_EPSILON;
    }

    function render() {
        const zoomed = isZoomed();
        if (zoomed) {
            imgEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
        } else {
            imgEl.style.transform = '';
        }
        imgEl.dataset.zoomScale = scale.toFixed(2);
        if (zoomedClass) {
            imgEl.classList.toggle(zoomedClass, zoomed);
            stageEl.classList.toggle(zoomedClass, zoomed);
        }
        if (typeof onChange === 'function') {
            onChange({ scale, tx, ty, zoomed });
        }
    }

    function applyTransform(nextScale, nextTx, nextTy) {
        const clampedScale = clampValue(nextScale, MIN_SCALE, getMaxScale());
        if (clampedScale <= ZOOM_EPSILON) {
            scale = MIN_SCALE;
            tx = 0;
            ty = 0;
        } else {
            const clamped = clampTranslation(clampedScale, nextTx, nextTy);
            scale = clampedScale;
            tx = clamped.tx;
            ty = clamped.ty;
        }
        render();
    }

    function zoomTo(targetScale, clientX, clientY) {
        if (destroyed) return;
        const nextScale = clampValue(targetScale, MIN_SCALE, getMaxScale());
        if (nextScale <= ZOOM_EPSILON) {
            applyTransform(MIN_SCALE, 0, 0);
            return;
        }
        const stageRect = getStageRect();
        const hasPoint = Number.isFinite(clientX) && Number.isFinite(clientY)
            && stageRect.width > 0 && stageRect.height > 0
            && (clientX !== 0 || clientY !== 0);
        if (!hasPoint) {
            const ratio = nextScale / scale;
            applyTransform(nextScale, tx * ratio, ty * ratio);
            return;
        }
        const cx = stageRect.left + stageRect.width / 2;
        const cy = stageRect.top + stageRect.height / 2;
        const px = clientX - cx;
        const py = clientY - cy;
        const ix = (px - tx) / scale;
        const iy = (py - ty) / scale;
        const nextTx = px - ix * nextScale;
        const nextTy = py - iy * nextScale;
        applyTransform(nextScale, nextTx, nextTy);
    }

    function zoomBy(factor, clientX, clientY) {
        if (!Number.isFinite(factor) || factor <= 0) return;
        zoomTo(scale * factor, clientX, clientY);
    }

    function reset() {
        touchMode = 'none';
        mousePanning = false;
        if (panningClass) stageEl.classList.remove(panningClass);
        applyTransform(MIN_SCALE, 0, 0);
    }

    function toggleZoom(clientX, clientY) {
        if (isZoomed()) {
            reset();
        } else {
            zoomTo(getToggleScale(), clientX, clientY);
        }
    }

    function markGesture() {
        const until = nowMs() + GESTURE_CLICK_GUARD_MS;
        suppressClickUntil = until;
        recentGestureUntil = until;
    }

    function setPanningClass(active) {
        if (panningClass) {
            stageEl.classList.toggle(panningClass, Boolean(active));
        }
    }

    // ---- Touch handlers (pinch-to-zoom + zoomed single-finger pan) ----

    const onTouchStart = (event) => {
        if (destroyed) return;
        const touches = event.touches;
        if (!touches || touches.length === 0) return;
        if (isInteractiveControl(event.target, stageEl, imgEl)) return;

        if (touches.length >= 2) {
            touchMode = 'pinch';
            pinchStartDist = Math.max(1, getTouchDistance(touches[0], touches[1]));
            pinchStartMid = getTouchMidpoint(touches[0], touches[1]);
            pinchStartScale = scale;
            pinchStartTx = tx;
            pinchStartTy = ty;
            panMoved = true;
            setPanningClass(true);
            markGesture();
            if (event.cancelable) event.preventDefault();
            return;
        }

        if (touches.length === 1 && isZoomed()) {
            touchMode = 'pan';
            panStartX = touches[0].clientX;
            panStartY = touches[0].clientY;
            panStartTx = tx;
            panStartTy = ty;
            panMoved = false;
            setPanningClass(true);
        } else {
            touchMode = 'none';
        }
    };

    const onTouchMove = (event) => {
        if (destroyed) return;
        const touches = event.touches;
        if (!touches || touches.length === 0) return;

        if (touches.length >= 2) {
            if (touchMode !== 'pinch') {
                touchMode = 'pinch';
                pinchStartDist = Math.max(1, getTouchDistance(touches[0], touches[1]));
                pinchStartMid = getTouchMidpoint(touches[0], touches[1]);
                pinchStartScale = scale;
                pinchStartTx = tx;
                pinchStartTy = ty;
            }
            const dist = getTouchDistance(touches[0], touches[1]);
            const mid = getTouchMidpoint(touches[0], touches[1]);
            const nextScale = clampValue(pinchStartScale * (dist / pinchStartDist), MIN_SCALE, getMaxScale());
            const stageRect = getStageRect();
            if (stageRect.width > 0 && stageRect.height > 0) {
                const cx = stageRect.left + stageRect.width / 2;
                const cy = stageRect.top + stageRect.height / 2;
                const ix = (pinchStartMid.x - cx - pinchStartTx) / pinchStartScale;
                const iy = (pinchStartMid.y - cy - pinchStartTy) / pinchStartScale;
                const nextTx = (mid.x - cx) - ix * nextScale;
                const nextTy = (mid.y - cy) - iy * nextScale;
                applyTransform(nextScale, nextTx, nextTy);
            } else {
                applyTransform(nextScale, 0, 0);
            }
            panMoved = true;
            markGesture();
            if (event.cancelable) event.preventDefault();
            return;
        }

        if (touchMode === 'pan' && touches.length === 1 && isZoomed()) {
            const dx = touches[0].clientX - panStartX;
            const dy = touches[0].clientY - panStartY;
            if (!panMoved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
                panMoved = true;
            }
            if (panMoved) {
                applyTransform(scale, panStartTx + dx, panStartTy + dy);
                markGesture();
                if (event.cancelable) event.preventDefault();
            }
        }
    };

    const onTouchEndOrCancel = (event) => {
        if (destroyed) return;
        const remaining = event.touches?.length || 0;
        if (touchMode === 'pinch' && remaining === 1) {
            // Transition smoothly from two-finger pinch to one-finger pan without jumping.
            markGesture();
            if (isZoomed()) {
                touchMode = 'pan';
                panStartX = event.touches[0].clientX;
                panStartY = event.touches[0].clientY;
                panStartTx = tx;
                panStartTy = ty;
                panMoved = true;
            } else {
                touchMode = 'none';
                setPanningClass(false);
            }
            return;
        }
        if (remaining === 0) {
            if (touchMode === 'pinch' || (touchMode === 'pan' && panMoved)) {
                markGesture();
            }
            touchMode = 'none';
            panMoved = false;
            setPanningClass(false);
            if (scale > MIN_SCALE && scale <= SNAP_TO_FIT_SCALE) {
                applyTransform(MIN_SCALE, 0, 0);
            }
        }
    };

    // ---- Wheel handler (desktop mouse wheel + trackpad pinch) ----

    const onWheel = (event) => {
        if (destroyed) return;
        if (isInteractiveControl(event.target, stageEl, imgEl)) return;
        if (!Number.isFinite(event.deltaY) || event.deltaY === 0) return;

        let normalizedDelta = event.deltaY;
        if (event.deltaMode === 1) normalizedDelta *= 16;
        else if (event.deltaMode === 2) normalizedDelta *= 400;

        const sensitivity = event.ctrlKey ? WHEEL_PINCH_SENSITIVITY : WHEEL_MOUSE_SENSITIVITY;
        const factor = Math.exp(-normalizedDelta * sensitivity);
        const nextScale = scale * factor;

        if (nextScale <= SNAP_TO_FIT_SCALE && normalizedDelta > 0 && isZoomed()) {
            applyTransform(MIN_SCALE, 0, 0);
        } else {
            zoomTo(nextScale, event.clientX, event.clientY);
        }
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
    };

    // ---- Mouse drag pan (desktop while zoomed) ----

    const onMouseMove = (event) => {
        if (!mousePanning || destroyed) return;
        const dx = event.clientX - panStartX;
        const dy = event.clientY - panStartY;
        if (!panMoved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
            panMoved = true;
        }
        if (panMoved) {
            applyTransform(scale, panStartTx + dx, panStartTy + dy);
            markGesture();
        }
    };

    const stopMousePan = () => {
        if (!mousePanning) return;
        if (panMoved) {
            markGesture();
        }
        mousePanning = false;
        panMoved = false;
        setPanningClass(false);
        win.removeEventListener('mousemove', onMouseMove);
        win.removeEventListener('mouseup', stopMousePan);
        win.removeEventListener('blur', stopMousePan);
    };

    const onMouseDown = (event) => {
        if (destroyed || event.button !== 0 || !isZoomed()) return;
        if (isInteractiveControl(event.target, stageEl, imgEl)) return;
        mousePanning = true;
        panStartX = event.clientX;
        panStartY = event.clientY;
        panStartTx = tx;
        panStartTy = ty;
        panMoved = false;
        setPanningClass(true);
        if (event.cancelable) event.preventDefault();
        win.addEventListener('mousemove', onMouseMove);
        win.addEventListener('mouseup', stopMousePan);
        win.addEventListener('blur', stopMousePan);
    };

    // ---- Click handler (toggle fit <-> zoomed without firing after pan/pinch) ----

    const onImgClick = (event) => {
        if (destroyed) return;
        if (stopClickPropagation) {
            event.stopPropagation();
        }
        if (nowMs() < suppressClickUntil) {
            suppressClickUntil = 0;
            return;
        }
        if (clickToToggle) {
            toggleZoom(event.clientX, event.clientY);
        }
    };

    const onLayoutChange = () => {
        if (destroyed || !isZoomed()) return;
        applyTransform(scale, tx, ty);
    };

    stageEl.addEventListener('touchstart', onTouchStart, { passive: false });
    stageEl.addEventListener('touchmove', onTouchMove, { passive: false });
    stageEl.addEventListener('touchend', onTouchEndOrCancel, { passive: true });
    stageEl.addEventListener('touchcancel', onTouchEndOrCancel, { passive: true });
    stageEl.addEventListener('wheel', onWheel, { passive: false });
    stageEl.addEventListener('mousedown', onMouseDown);
    imgEl.addEventListener('click', onImgClick);
    imgEl.addEventListener('load', onLayoutChange);
    win.addEventListener('resize', onLayoutChange);

    render();

    return {
        isZoomed,
        isGestureActive: () => touchMode === 'pinch' || (touchMode === 'pan' && panMoved) || (mousePanning && panMoved) || nowMs() < recentGestureUntil,
        consumeRecentGesture: () => {
            if (nowMs() < recentGestureUntil) {
                recentGestureUntil = 0;
                return true;
            }
            return false;
        },
        getScale: () => scale,
        getState: () => ({ scale, tx, ty, zoomed: isZoomed() }),
        zoomTo,
        zoomBy,
        toggleZoom,
        reset,
        clampNow: onLayoutChange,
        destroy: () => {
            if (destroyed) return;
            destroyed = true;
            stopMousePan();
            stageEl.removeEventListener('touchstart', onTouchStart);
            stageEl.removeEventListener('touchmove', onTouchMove);
            stageEl.removeEventListener('touchend', onTouchEndOrCancel);
            stageEl.removeEventListener('touchcancel', onTouchEndOrCancel);
            stageEl.removeEventListener('wheel', onWheel);
            stageEl.removeEventListener('mousedown', onMouseDown);
            imgEl.removeEventListener('click', onImgClick);
            imgEl.removeEventListener('load', onLayoutChange);
            win.removeEventListener('resize', onLayoutChange);
            imgEl.style.transform = '';
            delete imgEl.dataset.zoomScale;
            if (zoomedClass) {
                imgEl.classList.remove(zoomedClass);
                stageEl.classList.remove(zoomedClass);
            }
            if (panningClass) {
                stageEl.classList.remove(panningClass);
            }
        },
    };
}
