// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 将固定定位浮层锚定到可视视口（像素级）。
// Luker 在 <html> 上设置了 `-webkit-transform: translateZ(0)`（导致 <html> 成为
// `position: fixed` 的包含块），且部分主题也会给祖先节点加 transform。
// 过去每次 visualViewport resize/scroll 都会先归 0x0 再读 getBoundingClientRect()
// 并执行 void root.offsetWidth 触发双强制回流；现改为：
// 1. 仅在首次挂载、屏幕旋转或窗口显著变化时单次探测并缓存包含块偏移，常规热路径零归零、零强制回流；
// 2. 所有 window/visualViewport 监听统一经 requestAnimationFrame 合帧并在 destroy 时清理；
// 3. 对软键盘高度收缩做面板聚焦限定与 (40, layoutHeight * 0.65) 区间滤波，过滤瞬态野值与微小抖动。

const KEYBOARD_MIN_SHRINK_PX = 40;
const KEYBOARD_MAX_SHRINK_RATIO = 0.65;
const MAJOR_RESIZE_WIDTH_DELTA = 100;
const NON_KEYBOARD_INPUT_TYPES = new Set([
    'button',
    'checkbox',
    'color',
    'file',
    'hidden',
    'image',
    'radio',
    'range',
    'reset',
    'submit',
]);

/**
 * 穿透可能存在的 Shadow DOM，获取当前真实聚焦元素。
 * @param {Document | null | undefined} doc
 * @returns {Element | null}
 */
function getDeepActiveElement(doc) {
    let active = doc?.activeElement || null;
    while (active?.shadowRoot?.activeElement) {
        active = active.shadowRoot.activeElement;
    }
    return active;
}

/**
 * 判断元素是否为可能唤起软键盘的可输入控件（INPUT/TEXTAREA/SELECT/[contenteditable]）。
 * @param {Element | null | undefined} el
 * @returns {boolean}
 */
function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const htmlEl = /** @type {HTMLElement} */ (el);
    const tag = htmlEl.tagName;
    if (tag === 'INPUT') {
        const input = /** @type {HTMLInputElement} */ (htmlEl);
        if (input.disabled || input.readOnly) return false;
        const type = String(input.type || 'text').toLowerCase();
        return !NON_KEYBOARD_INPUT_TYPES.has(type);
    }
    if (tag === 'TEXTAREA') {
        const area = /** @type {HTMLTextAreaElement} */ (htmlEl);
        return !area.disabled && !area.readOnly;
    }
    if (tag === 'SELECT') {
        const select = /** @type {HTMLSelectElement} */ (htmlEl);
        return !select.disabled;
    }
    if (htmlEl.isContentEditable) return true;
    const ce = htmlEl.getAttribute?.('contenteditable');
    return ce === '' || ce === 'true' || ce === 'plaintext-only';
}

/**
 * 检测祖先链是否存在可能建立 fixed 包含块的 transform/perspective/filter。
 * @param {HTMLElement} root
 * @param {Window & typeof globalThis} win
 * @returns {boolean}
 */
function hasContainingBlockAncestor(root, win) {
    if (typeof win?.getComputedStyle !== 'function') return false;
    let cur = root.parentElement;
    while (cur) {
        const cs = win.getComputedStyle(cur);
        if (cs) {
            const transform = cs.transform || cs.webkitTransform;
            if (transform && transform !== 'none') return true;
            const perspective = cs.perspective || cs.webkitPerspective;
            if (perspective && perspective !== 'none') return true;
            const filter = cs.filter;
            if (filter && filter !== 'none') return true;
        }
        cur = cur.parentElement;
    }
    return false;
}

/**
 * @param {HTMLElement} root
 * @param {{ layout?: ((vw: number, vh: number) => ({ left: number, top: number, width: number, height: number } | false | null)) | null, vhVar?: string | null, resetAnimation?: boolean, isActive?: (() => boolean) | null }} [options]
 * @returns {{ refresh: (opts?: { recalibrate?: boolean, immediate?: boolean }) => void, destroy: () => void }}
 */
export function fitToViewport(root, { layout = null, vhVar = '--lw-vh', resetAnimation = true, isActive = null } = {}) {
    const doc = root.ownerDocument || null;
    const win = doc?.defaultView || globalThis;
    const vv = win.visualViewport || null;

    let frame = 0;
    let lateTimer = 0;
    let destroyed = false;

    // 缓存包含块原点偏移：仅在首次挂载、旋转或宽度显著变化时单次校准
    let calibrated = false;
    let needsCalibration = true;
    let originOffsetX = 0;
    let originOffsetY = 0;
    let lastCalibratedW = 0;
    let lastStableVh = 0;

    function isVisible() {
        if (destroyed || !root.isConnected || root.hidden) return false;
        if (typeof isActive === 'function' && !isActive()) return false;
        return true;
    }

    function cancelScheduledFrame() {
        if (!frame) return;
        if (typeof win.cancelAnimationFrame === 'function') {
            win.cancelAnimationFrame(frame);
        } else if (typeof globalThis.cancelAnimationFrame === 'function') {
            globalThis.cancelAnimationFrame(frame);
        }
        frame = 0;
    }

    function clearLateTimer() {
        if (!lateTimer) return;
        clearTimeout(lateTimer);
        lateTimer = 0;
    }

    /**
     * 解析当前可视视口宽高与偏移，并对移动端软键盘动画野值做聚焦限定与区间滤波。
     */
    function resolveViewportMetrics() {
        const layoutW = Math.round(win.innerWidth || doc?.documentElement?.clientWidth || 0);
        const layoutH = Math.round(win.innerHeight || doc?.documentElement?.clientHeight || 0);

        if (!vv) {
            lastStableVh = layoutH;
            return { vw: layoutW, vh: layoutH, offsetLeft: 0, offsetTop: 0, layoutW, layoutH };
        }

        const rawW = Number.isFinite(vv.width) && vv.width > 0 ? Math.round(vv.width) : layoutW;
        const rawH = Number.isFinite(vv.height) && vv.height > 0 ? Math.round(vv.height) : layoutH;
        const rawOffsetLeft = Number.isFinite(vv.offsetLeft) ? Math.round(vv.offsetLeft) : 0;
        const rawOffsetTop = Number.isFinite(vv.offsetTop) ? Math.round(vv.offsetTop) : 0;
        const scale = Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;

        // 双指缩放状态下直接遵循 visualViewport 真实可视区域
        if (scale > 1.02 || layoutH <= 0) {
            lastStableVh = rawH;
            return { vw: rawW, vh: rawH, offsetLeft: rawOffsetLeft, offsetTop: rawOffsetTop, layoutW, layoutH };
        }

        const shrink = layoutH - rawH;
        const maxShrink = layoutH * KEYBOARD_MAX_SHRINK_RATIO;

        // 未收缩（含键盘已收起）：立即恢复完整视口高度
        if (shrink <= 0) {
            lastStableVh = rawH;
            return { vw: rawW, vh: rawH, offsetLeft: rawOffsetLeft, offsetTop: rawOffsetTop, layoutW, layoutH };
        }

        // 瞬态野值过滤：超过布局高度 65% 的异常塌缩，沿用最近稳定高度防止闪烁跳动
        if (shrink >= maxShrink) {
            const fallbackVh = lastStableVh > 0 && lastStableVh <= layoutH ? lastStableVh : layoutH;
            return { vw: rawW, vh: fallbackVh, offsetLeft: rawOffsetLeft, offsetTop: 0, layoutW, layoutH };
        }

        // 微小抖动过滤：<= 40px 的键盘动画首尾帧或地址栏微颤直接忽略，保持稳定高度
        if (shrink <= KEYBOARD_MIN_SHRINK_PX) {
            const stableVh = layoutH;
            lastStableVh = stableVh;
            return { vw: rawW, vh: stableVh, offsetLeft: rawOffsetLeft, offsetTop: 0, layoutW, layoutH };
        }

        // 合理收缩区间 (40, layoutH * 0.65)：
        // 面板内可输入控件聚焦或无外部可输入控件抢焦点时平滑应用收缩；
        // 若焦点明确位于宿主外部输入框（如主聊天框），则不跟随宿主软键盘抖动当前面板
        const active = getDeepActiveElement(doc);
        const activeEditable = isEditableElement(active);
        const panelEditableFocused = activeEditable && root.contains(active);
        const externalEditableFocused = activeEditable && !panelEditableFocused;

        if (externalEditableFocused) {
            lastStableVh = layoutH;
            return { vw: rawW, vh: layoutH, offsetLeft: rawOffsetLeft, offsetTop: 0, layoutW, layoutH };
        }

        lastStableVh = rawH;
        return { vw: rawW, vh: rawH, offsetLeft: rawOffsetLeft, offsetTop: rawOffsetTop, layoutW, layoutH };
    }

    function apply() {
        frame = 0;
        if (!isVisible()) return;

        const { vw, vh, offsetLeft, offsetTop, layoutW } = resolveViewportMetrics();
        const box = layout?.(vw, vh) ?? { left: 0, top: 0, width: vw, height: vh };
        if (box === false) return;

        const left = offsetLeft + box.left;
        const top = offsetTop + box.top;

        // 仅在首次挂载或需要重校准时执行单次 containing-block 原点探测
        const shouldCalibrate = !calibrated || needsCalibration;
        let savedAnimation = '';
        let savedTransform = '';
        let savedTransition = '';

        if (shouldCalibrate) {
            savedAnimation = root.style.animation;
            savedTransform = root.style.transform;
            savedTransition = root.style.transition;
            if (resetAnimation) root.style.animation = 'none';
            root.style.transition = 'none';
            root.style.transform = 'none';
            root.style.position = 'fixed';
            root.style.left = '0px';
            root.style.top = '0px';
            root.style.right = 'auto';
            root.style.bottom = 'auto';
            root.style.width = '0px';
            root.style.height = '0px';
            const origin = root.getBoundingClientRect();
            originOffsetX = Number.isFinite(origin?.left) ? origin.left : 0;
            originOffsetY = Number.isFinite(origin?.top) ? origin.top : 0;
            calibrated = true;
            needsCalibration = false;
            lastCalibratedW = layoutW;
        }

        const nextLeft = `${left - originOffsetX}px`;
        const nextTop = `${top - originOffsetY}px`;
        const nextWidth = `${box.width}px`;
        const nextHeight = `${box.height}px`;
        const nextVhVar = `${vh / 100}px`;

        if (root.style.position !== 'fixed') root.style.position = 'fixed';
        if (root.style.right !== 'auto') root.style.right = 'auto';
        if (root.style.bottom !== 'auto') root.style.bottom = 'auto';
        if (root.style.left !== nextLeft) root.style.left = nextLeft;
        if (root.style.top !== nextTop) root.style.top = nextTop;
        if (root.style.width !== nextWidth) root.style.width = nextWidth;
        if (root.style.height !== nextHeight) root.style.height = nextHeight;
        if (vhVar && root.style.getPropertyValue(vhVar) !== nextVhVar) {
            root.style.setProperty(vhVar, nextVhVar);
        }

        if (shouldCalibrate) {
            root.style.transform = savedTransform;
            if (resetAnimation) root.style.animation = savedAnimation;
            void root.offsetWidth;
            root.style.transition = savedTransition;
        }
    }

    function schedule() {
        if (!isVisible() || frame) return;
        if (typeof win.requestAnimationFrame === 'function') {
            frame = win.requestAnimationFrame(apply);
        } else if (typeof globalThis.requestAnimationFrame === 'function') {
            frame = globalThis.requestAnimationFrame(apply);
        } else {
            apply();
        }
    }

    function onWindowResize() {
        const nextW = Math.round(win.innerWidth || doc?.documentElement?.clientWidth || 0);
        const majorWidthChange = Math.abs(nextW - lastCalibratedW) > MAJOR_RESIZE_WIDTH_DELTA;

        if (!isVisible()) {
            lastStableVh = 0;
            if (calibrated && majorWidthChange) {
                needsCalibration = true;
            }
            return;
        }

        if (majorWidthChange) {
            lastStableVh = 0;
            if (originOffsetX !== 0 || originOffsetY !== 0 || hasContainingBlockAncestor(root, win)) {
                needsCalibration = true;
            }
        }
        schedule();
    }

    function onOrientation() {
        lastStableVh = 0;
        needsCalibration = true;
        clearLateTimer();
        if (!isVisible()) return;
        schedule();
        // iOS 旋转后短时间内仍可能上报旧尺寸，延迟补做一次校准
        lateTimer = setTimeout(() => {
            lateTimer = 0;
            if (!isVisible()) return;
            lastStableVh = 0;
            needsCalibration = true;
            schedule();
        }, 350);
    }

    /**
     * 面板内可输入控件焦点变化时重算视口，确保软键盘弹出/切入/收起平稳衔接。
     * @param {FocusEvent} event
     */
    function onFocusChange(event) {
        if (!vv || !isVisible()) return;
        if (isEditableElement(/** @type {Element | null} */ (event.target))) {
            schedule();
        }
    }

    win.addEventListener('resize', onWindowResize);
    win.addEventListener('orientationchange', onOrientation);
    vv?.addEventListener('resize', schedule);
    vv?.addEventListener('scroll', schedule);
    root.addEventListener('focusin', onFocusChange);
    root.addEventListener('focusout', onFocusChange);
    apply();

    return {
        refresh(opts) {
            if (opts && opts.recalibrate) needsCalibration = true;
            if (!isVisible()) {
                cancelScheduledFrame();
                clearLateTimer();
                return;
            }
            if (opts && opts.immediate) {
                cancelScheduledFrame();
                apply();
                return;
            }
            schedule();
        },
        destroy() {
            destroyed = true;
            cancelScheduledFrame();
            clearLateTimer();
            win.removeEventListener('resize', onWindowResize);
            win.removeEventListener('orientationchange', onOrientation);
            vv?.removeEventListener('resize', schedule);
            vv?.removeEventListener('scroll', schedule);
            root.removeEventListener('focusin', onFocusChange);
            root.removeEventListener('focusout', onFocusChange);
        },
    };
}
