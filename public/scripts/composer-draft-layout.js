const WRAPPED_ATTRIBUTE = 'data-composer-draft-wrap';
const LAYOUT_ATTRIBUTE = 'data-composer-draft-layout';
const ANIMATING_ATTRIBUTE = 'data-composer-draft-animating';
const PIXEL_LENGTH = /^(?:\d+(?:\.\d*)?|\.\d+)px$/i;
// Reserve space for the text caret and subpixel line-break rounding so the
// compact textarea does not wrap onto a second line before expanding.
const CARET_SAFETY_PX = 8;
const TRANSITION_DURATION_MS = 280;
const TRANSITION_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
let activeLayout;

function parsePx(value) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function prefersReducedMotion() {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

function getHorizontalInset(inputStyle) {
    if (inputStyle.boxSizing !== 'border-box') {
        return 0;
    }
    return parsePx(inputStyle.paddingLeft)
        + parsePx(inputStyle.paddingRight)
        + parsePx(inputStyle.borderLeftWidth)
        + parsePx(inputStyle.borderRightWidth);
}

function getCompactLayout(row, input, insetX) {
    const style = getComputedStyle(row);
    if (style.display === 'grid' || style.display === 'inline-grid') {
        // Use the compact middle track even when the textarea spans all three.
        const tracks = style.gridTemplateColumns.trim().split(/\s+/);
        if (tracks.length !== 3 || !tracks.every(track => PIXEL_LENGTH.test(track))) {
            return null;
        }
        return {
            mode: 'grid',
            width: Math.max(0, Number.parseFloat(tracks[1]) - insetX),
        };
    }

    if (style.display === 'flex' || style.display === 'inline-flex') {
        if (style.flexDirection !== 'row' && style.flexDirection !== 'row-reverse') {
            return null;
        }
        const rowRect = row.getBoundingClientRect();
        if (rowRect.width <= 0) {
            return null;
        }
        const rowInnerWidth = rowRect.width
            - parsePx(style.paddingLeft)
            - parsePx(style.paddingRight)
            - parsePx(style.borderLeftWidth)
            - parsePx(style.borderRightWidth);
        const colGap = parsePx(style.columnGap);
        let siblingsWidth = 0;
        let siblingCount = 0;
        for (const child of row.children) {
            if (child === input) continue;
            const childStyle = getComputedStyle(child);
            if (childStyle.display === 'none' || childStyle.position === 'absolute' || childStyle.position === 'fixed') {
                continue;
            }
            siblingsWidth += child.getBoundingClientRect().width;
            siblingCount += 1;
        }
        return {
            mode: 'flex',
            width: Math.max(0, rowInnerWidth - siblingsWidth - siblingCount * colGap - insetX),
        };
    }

    return null;
}

export function refreshComposerDraftLayout() {
    activeLayout?.refresh();
}

export function applyComposerDraftLayout(enabled, { onWrapChange = null } = {}) {
    if (!enabled) {
        activeLayout?.detach();
        activeLayout = undefined;
        return;
    }

    const form = document.getElementById('send_form');
    const row = form?.querySelector('#nonQRFormItems');
    const input = row?.querySelector('#send_textarea');
    if (!row || !input) {
        activeLayout?.detach();
        activeLayout = undefined;
        return;
    }

    if (activeLayout?.form === form && activeLayout.row === row && activeLayout.input === input) {
        activeLayout.setOnWrapChange(onWrapChange);
        activeLayout.refresh();
        return;
    }
    activeLayout?.detach();

    const measure = document.createElement('canvas').getContext('2d');
    const observedControls = Array.from(row.querySelectorAll('#leftSendForm, #rightSendForm'));
    let frame = 0;
    let collapsedInsetX = null;
    let wrapCallback = onWrapChange;
    let activeAnimations = [];
    let activeTargetInputHeight = null;
    let hasMeasured = false;
    let animateNextUpdate = false;
    let lastObservedWidths = null;
    let lastSettledSnapshot = null;

    function measureObservedWidths() {
        let controlsWidth = 0;
        for (const control of observedControls) {
            controlsWidth += control.getBoundingClientRect().width;
        }
        return {
            rowWidth: row.getBoundingClientRect().width,
            controlsWidth,
        };
    }

    function cancelAnimations() {
        activeTargetInputHeight = null;
        if (activeAnimations.length === 0) {
            form.removeAttribute(ANIMATING_ATTRIBUTE);
            return;
        }
        const pending = activeAnimations;
        activeAnimations = [];
        for (const anim of pending) {
            anim.onfinish = null;
            anim.oncancel = null;
            anim.cancel();
        }
        form.removeAttribute(ANIMATING_ATTRIBUTE);
    }

    function captureSnapshot() {
        const inputStyle = getComputedStyle(input);
        const formStyle = getComputedStyle(form);
        const controls = [];
        for (const child of row.children) {
            if (child === input) continue;
            const childStyle = getComputedStyle(child);
            if (childStyle.display === 'none' || childStyle.position === 'absolute' || childStyle.position === 'fixed') {
                continue;
            }
            controls.push({ element: child, rect: child.getBoundingClientRect() });
        }
        return {
            wrapped: form.hasAttribute(WRAPPED_ATTRIBUTE),
            rowRect: row.getBoundingClientRect(),
            inputRect: input.getBoundingClientRect(),
            inputInsetLeft: parsePx(inputStyle.paddingLeft) + parsePx(inputStyle.borderLeftWidth),
            inputInsetTop: parsePx(inputStyle.paddingTop) + parsePx(inputStyle.borderTopWidth),
            formBorderRadius: formStyle.borderRadius,
            controls,
        };
    }

    function playTransition(before, wrapped) {
        const after = captureSnapshot();
        const rowDeltaH = after.rowRect.height - before.rowRect.height;
        const inputDeltaH = after.inputRect.height - before.inputRect.height;
        const hasText = Boolean(input.value);
        const lineHeight = parsePx(getComputedStyle(input).lineHeight) || parsePx(getComputedStyle(input).fontSize) * 1.2 || 16;
        // Only lock textarea height when growing by roughly half a line or more
        // into multi-line expanded text, or collapsing with visible text; avoid
        // locking height on 1-line padding deltas so continued typing onto line 2 never clips.
        const animateInputHeight = wrapped
            ? inputDeltaH > lineHeight * 0.5
            : (hasText && Math.abs(inputDeltaH) > 1);
        const inputDx = hasText
            ? (before.inputRect.left + before.inputInsetLeft) - (after.inputRect.left + after.inputInsetLeft)
            : 0;
        const inputDy = hasText
            ? (animateInputHeight
                ? (before.inputRect.bottom - after.inputRect.bottom) + (before.inputInsetTop - after.inputInsetTop)
                : (before.inputRect.top + before.inputInsetTop) - (after.inputRect.top + after.inputInsetTop))
            : 0;
        const radiusChanged = before.formBorderRadius !== after.formBorderRadius;

        const movedControls = [];
        for (const { element, rect: beforeRect } of before.controls) {
            const afterRect = element.getBoundingClientRect();
            const dx = beforeRect.left - afterRect.left;
            const dy = beforeRect.top - afterRect.top;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
                movedControls.push({ element, dx, dy });
            }
        }

        if (
            Math.abs(rowDeltaH) <= 0.5
            && Math.abs(inputDx) <= 0.5
            && Math.abs(inputDy) <= 0.5
            && !animateInputHeight
            && !radiusChanged
            && movedControls.length === 0
        ) {
            lastSettledSnapshot = after;
            return;
        }

        form.setAttribute(ANIMATING_ATTRIBUTE, '');
        const timing = { duration: TRANSITION_DURATION_MS, easing: TRANSITION_EASING };
        const animations = [];

        if (Math.abs(rowDeltaH) > 0.5) {
            animations.push(row.animate(
                [
                    { height: `${before.rowRect.height}px` },
                    { height: `${after.rowRect.height}px` },
                ],
                timing,
            ));
        }

        const hasTransform = Math.abs(inputDx) > 0.5 || Math.abs(inputDy) > 0.5;
        if (hasTransform || animateInputHeight) {
            const inputFrom = {};
            const inputTo = {};
            if (hasTransform) {
                inputFrom.transform = `translate3d(${inputDx}px, ${inputDy}px, 0)`;
                inputTo.transform = 'translate3d(0px, 0px, 0)';
            }
            if (animateInputHeight) {
                inputFrom.height = `${before.inputRect.height}px`;
                inputFrom.minHeight = '0px';
                inputTo.height = `${after.inputRect.height}px`;
                inputTo.minHeight = '0px';
            }

            // Arc the text slightly around the bottom-left controls: on expand,
            // rise clear of the icons before sweeping left; on collapse, clear
            // the icons horizontally before dropping back into the compact row.
            const useArc = Math.abs(inputDx) > 8 && Math.abs(inputDy) > 8;
            if (useArc) {
                const midOffset = 0.36;
                const midDxFactor = wrapped ? 0.92 : 0.08;
                const midDyFactor = 1 - midOffset;
                const inputMid = {
                    offset: midOffset,
                    transform: `translate3d(${inputDx * midDxFactor}px, ${inputDy * midDyFactor}px, 0)`,
                };
                if (animateInputHeight) {
                    const midH = before.inputRect.height + inputDeltaH * midOffset;
                    inputMid.height = `${midH}px`;
                    inputMid.minHeight = '0px';
                }
                animations.push(input.animate([inputFrom, inputMid, inputTo], timing));
            } else {
                animations.push(input.animate([inputFrom, inputTo], timing));
            }
        }

        if (radiusChanged) {
            animations.push(form.animate(
                [
                    { borderRadius: before.formBorderRadius },
                    { borderRadius: after.formBorderRadius },
                ],
                timing,
            ));
        }

        for (const { element, dx, dy } of movedControls) {
            animations.push(element.animate(
                [
                    { transform: `translate3d(${dx}px, ${dy}px, 0)` },
                    { transform: 'translate3d(0px, 0px, 0)' },
                ],
                timing,
            ));
        }

        if (animations.length === 0) {
            form.removeAttribute(ANIMATING_ATTRIBUTE);
            lastSettledSnapshot = after;
            return;
        }

        activeAnimations = animations;
        activeTargetInputHeight = wrapped ? after.inputRect.height : null;
        let remaining = animations.length;
        const onSettled = () => {
            remaining -= 1;
            if (remaining <= 0 && activeAnimations === animations) {
                activeAnimations = [];
                activeTargetInputHeight = null;
                form.removeAttribute(ANIMATING_ATTRIBUTE);
                lastObservedWidths = measureObservedWidths();
                lastSettledSnapshot = captureSnapshot();
            }
        };
        for (const anim of animations) {
            anim.onfinish = onSettled;
            anim.oncancel = onSettled;
        }
    }

    function setWrapped(wrapped, mode, animate = false) {
        const wasWrapped = form.hasAttribute(WRAPPED_ATTRIBUTE);
        const wasFlex = form.getAttribute(LAYOUT_ATTRIBUTE) === 'flex';
        const isFlex = wrapped && mode === 'flex';
        const shouldAnimate = animate
            && wasWrapped !== wrapped
            && hasMeasured
            && !prefersReducedMotion()
            && typeof row.animate === 'function'
            && (wasFlex || isFlex);

        let before = null;
        if (shouldAnimate) {
            const currentRowRect = row.getBoundingClientRect();
            const canUseSettled = activeAnimations.length === 0
                && lastSettledSnapshot
                && lastSettledSnapshot.wrapped === wasWrapped
                && Math.abs(lastSettledSnapshot.rowRect.width - currentRowRect.width) <= 0.5
                && Math.abs(lastSettledSnapshot.rowRect.left - currentRowRect.left) <= 0.5
                && Math.abs(lastSettledSnapshot.rowRect.bottom - currentRowRect.bottom) <= 0.5;
            before = canUseSettled ? lastSettledSnapshot : captureSnapshot();
        }
        if (wasWrapped !== wrapped) {
            cancelAnimations();
        } else if (
            wrapped
            && activeAnimations.length > 0
            && activeTargetInputHeight !== null
            && Math.max(input.scrollHeight, input.getBoundingClientRect().height) > activeTargetInputHeight + 2
        ) {
            // Release in-flight row/input height animation immediately when continued typing grows to another line.
            cancelAnimations();
        }

        form.toggleAttribute(WRAPPED_ATTRIBUTE, wrapped);
        if (isFlex) {
            form.setAttribute(LAYOUT_ATTRIBUTE, 'flex');
        } else {
            form.removeAttribute(LAYOUT_ATTRIBUTE);
        }
        if (wasWrapped !== wrapped) {
            wrapCallback?.(wrapped);
            if (before) {
                playTransition(before, wrapped);
            }
        }
        if (activeAnimations.length === 0) {
            lastSettledSnapshot = captureSnapshot();
        }
    }

    function update() {
        frame = 0;
        const shouldAnimate = animateNextUpdate;
        animateNextUpdate = false;
        const text = input.value;
        if (!text) {
            setWrapped(false, null, shouldAnimate);
            collapsedInsetX = getHorizontalInset(getComputedStyle(input));
            hasMeasured = true;
            lastObservedWidths = measureObservedWidths();
            return;
        }

        const inputStyle = getComputedStyle(input);
        if (!form.hasAttribute(WRAPPED_ATTRIBUTE)) {
            collapsedInsetX = getHorizontalInset(inputStyle);
        }
        const insetX = collapsedInsetX ?? getHorizontalInset(inputStyle);
        const layout = getCompactLayout(row, input, insetX);
        if (!layout) {
            setWrapped(false, null, shouldAnimate);
            hasMeasured = true;
            lastObservedWidths = measureObservedWidths();
            return;
        }
        if (form.hasAttribute(WRAPPED_ATTRIBUTE) || text.includes('\n')) {
            // Once expanded, stay expanded while non-empty so editing or IME
            // commits near the threshold never bounce the layout back and forth.
            setWrapped(true, layout.mode, shouldAnimate);
            hasMeasured = true;
            lastObservedWidths = measureObservedWidths();
            return;
        }

        if (measure) {
            const { fontStyle, fontWeight, fontSize, fontFamily, letterSpacing, wordSpacing } = inputStyle;
            measure.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
            if ('letterSpacing' in measure) {
                measure.letterSpacing = letterSpacing === 'normal' ? '0px' : letterSpacing;
            }
            if ('wordSpacing' in measure) {
                measure.wordSpacing = wordSpacing === 'normal' ? '0px' : wordSpacing;
            }
        }
        const tabSize = Number.parseInt(inputStyle.tabSize, 10) || 8;
        const measuredText = text.includes('\t') ? text.replace(/\t/g, ' '.repeat(tabSize)) : text;
        const wrapThreshold = Math.max(0, layout.width - CARET_SAFETY_PX);
        const shouldWrap = Boolean(measure && measure.measureText(measuredText).width > wrapThreshold);
        setWrapped(shouldWrap, shouldWrap ? layout.mode : null, shouldAnimate);
        hasMeasured = true;
        lastObservedWidths = measureObservedWidths();
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(update);
    }

    function onInput() {
        animateNextUpdate = true;
        schedule();
    }

    function refresh() {
        animateNextUpdate = false;
        cancelAnimations();
        collapsedInsetX = null;
        lastSettledSnapshot = null;
        schedule();
    }

    const observer = new ResizeObserver(() => {
        const nextWidths = measureObservedWidths();
        if (activeAnimations.length > 0) {
            if (
                lastObservedWidths
                && Math.abs(nextWidths.rowWidth - lastObservedWidths.rowWidth) <= 0.5
                && Math.abs(nextWidths.controlsWidth - lastObservedWidths.controlsWidth) <= 0.5
            ) {
                return;
            }
            cancelAnimations();
        }
        lastObservedWidths = nextWidths;
        schedule();
    });
    observer.observe(row);
    for (const control of observedControls) {
        observer.observe(control);
    }
    input.addEventListener('input', onInput);
    document.fonts?.addEventListener('loadingdone', refresh);

    activeLayout = {
        form,
        row,
        input,
        schedule,
        refresh,
        setOnWrapChange(nextCallback) {
            wrapCallback = nextCallback;
        },
        detach() {
            observer.disconnect();
            cancelAnimationFrame(frame);
            cancelAnimations();
            lastSettledSnapshot = null;
            input.removeEventListener('input', onInput);
            document.fonts?.removeEventListener('loadingdone', refresh);
            const wasWrapped = form.hasAttribute(WRAPPED_ATTRIBUTE);
            form.removeAttribute(WRAPPED_ATTRIBUTE);
            form.removeAttribute(LAYOUT_ATTRIBUTE);
            if (wasWrapped) {
                wrapCallback?.(false);
            }
        },
    };
    schedule();
}
