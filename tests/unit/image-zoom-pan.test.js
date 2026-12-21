/**
 * @jest-environment jsdom
 */

import { jest } from '@jest/globals';
import { attachImageZoomPan } from '../../public/scripts/lib/image-zoom-pan.js';
import { openImageLightbox, isPlainPrimaryClick } from '../../public/scripts/lib/image-lightbox.js';
import { createRunStore, createRunPanel } from '../../public/scripts/run-panel/index.js';
import { renderSections } from '../../public/scripts/run-panel/dock-sections.js';

function makeTouch(clientX, clientY, identifier = 0) {
    return { clientX, clientY, identifier };
}

function dispatchTouch(target, type, touches, changedTouches = touches) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'touches', { value: touches });
    Object.defineProperty(event, 'changedTouches', { value: changedTouches });
    target.dispatchEvent(event);
    return event;
}

function createStageWithRect({ stageWidth = 400, stageHeight = 600, imgWidth = 300, imgHeight = 400, naturalWidth = 1200, naturalHeight = 1600 } = {}) {
    const stage = document.createElement('div');
    const img = document.createElement('img');
    stage.appendChild(img);
    document.body.appendChild(stage);

    stage.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: stageWidth,
        bottom: stageHeight,
        width: stageWidth,
        height: stageHeight,
    });
    Object.defineProperty(img, 'clientWidth', { configurable: true, value: imgWidth });
    Object.defineProperty(img, 'clientHeight', { configurable: true, value: imgHeight });
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: naturalWidth });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: naturalHeight });
    return { stage, img };
}

describe('attachImageZoomPan', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        jest.restoreAllMocks();
    });

    test('supports continuous two-finger pinch zoom, zoomed pan with clamping, and suppresses post-gesture click', () => {
        const { stage, img } = createStageWithRect();
        const updates = [];
        const ctl = attachImageZoomPan(stage, img, {
            onChange: (state) => updates.push(state),
        });

        // Initial state is fitted at 1x
        expect(ctl.isZoomed()).toBe(false);
        expect(ctl.getScale()).toBe(1);
        expect(img.classList.contains('is-zoomed')).toBe(false);

        // Two-finger pinch out from 100px to 180px => 1.8x continuous scale
        const startEv = dispatchTouch(stage, 'touchstart', [makeTouch(150, 300, 1), makeTouch(250, 300, 2)]);
        expect(startEv.defaultPrevented).toBe(true);
        const moveEv = dispatchTouch(stage, 'touchmove', [makeTouch(110, 300, 1), makeTouch(290, 300, 2)]);
        expect(moveEv.defaultPrevented).toBe(true);
        expect(ctl.getScale()).toBeCloseTo(1.8, 2);
        expect(ctl.isZoomed()).toBe(true);
        expect(img.classList.contains('is-zoomed')).toBe(true);
        expect(stage.classList.contains('is-zoomed')).toBe(true);
        expect(img.style.transform).toContain('scale(1.8000)');

        // Lift both fingers
        dispatchTouch(stage, 'touchend', [], [makeTouch(110, 300, 1), makeTouch(290, 300, 2)]);

        // Immediate synthetic click right after pinch must not reset zoom
        img.click();
        expect(ctl.getScale()).toBeCloseTo(1.8, 2);

        // Single-finger drag while zoomed pans within clamped bounds:
        // scaledW = 300 * 1.8 = 540, stageW = 400 => maxOffsetX = 70
        // scaledH = 400 * 1.8 = 720, stageH = 600 => maxOffsetY = 60
        dispatchTouch(stage, 'touchstart', [makeTouch(200, 300, 3)]);
        const panEv = dispatchTouch(stage, 'touchmove', [makeTouch(350, 150, 3)]);
        expect(panEv.defaultPrevented).toBe(true);
        expect(ctl.getState().tx).toBeCloseTo(70, 1);
        expect(ctl.getState().ty).toBeCloseTo(-60, 1);
        dispatchTouch(stage, 'touchend', [], [makeTouch(350, 150, 3)]);

        // Pinch back down close to 1x snaps cleanly back to fit
        dispatchTouch(stage, 'touchstart', [makeTouch(100, 300, 4), makeTouch(280, 300, 5)]);
        dispatchTouch(stage, 'touchmove', [makeTouch(149, 300, 4), makeTouch(250, 300, 5)]);
        dispatchTouch(stage, 'touchend', [], [makeTouch(149, 300, 4), makeTouch(250, 300, 5)]);
        expect(ctl.isZoomed()).toBe(false);
        expect(ctl.getScale()).toBe(1);
        expect(ctl.getState().tx).toBe(0);
        expect(ctl.getState().ty).toBe(0);
        expect(img.style.transform).toBe('');
        expect(updates.at(-1).zoomed).toBe(false);

        ctl.destroy();
    });

    test('leaves single-finger touch untouched at 1x so slide swipe gestures still work', () => {
        const { stage, img } = createStageWithRect();
        const ctl = attachImageZoomPan(stage, img);

        const startEv = dispatchTouch(stage, 'touchstart', [makeTouch(250, 300, 1)]);
        const moveEv = dispatchTouch(stage, 'touchmove', [makeTouch(120, 300, 1)]);
        dispatchTouch(stage, 'touchend', [], [makeTouch(120, 300, 1)]);

        expect(startEv.defaultPrevented).toBe(false);
        expect(moveEv.defaultPrevented).toBe(false);
        expect(ctl.isZoomed()).toBe(false);

        ctl.destroy();
    });

    test('zooms continuously via mouse wheel and supports zoomed mouse drag panning', () => {
        const { stage, img } = createStageWithRect();
        const ctl = attachImageZoomPan(stage, img);

        const wheelIn = new WheelEvent('wheel', { deltaY: -200, clientX: 200, clientY: 300, bubbles: true, cancelable: true });
        stage.dispatchEvent(wheelIn);
        expect(wheelIn.defaultPrevented).toBe(true);
        expect(ctl.getScale()).toBeGreaterThan(1.3);
        expect(ctl.isZoomed()).toBe(true);

        const prevScale = ctl.getScale();
        stage.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 200, clientY: 300, bubbles: true, cancelable: true }));
        window.dispatchEvent(new MouseEvent('mousemove', { clientX: 240, clientY: 280, bubbles: true }));
        window.dispatchEvent(new MouseEvent('mouseup', { clientX: 240, clientY: 280, bubbles: true }));

        expect(ctl.getState().tx).toBeGreaterThan(0);
        // Click immediately after mouse pan must not toggle zoom off
        img.click();
        expect(ctl.getScale()).toBeCloseTo(prevScale, 3);

        // Wheel zoom back out returns to 1x
        stage.dispatchEvent(new WheelEvent('wheel', { deltaY: 600, clientX: 200, clientY: 300, bubbles: true, cancelable: true }));
        expect(ctl.isZoomed()).toBe(false);
        expect(ctl.getScale()).toBe(1);

        ctl.destroy();
    });

    test('toggleZoom uses native resolution ratio and respects GPU texture layer ceiling', () => {
        // 1200x1600 image fitted into 300x400 => nativeScale = 4x
        const { stage, img } = createStageWithRect({ imgWidth: 300, imgHeight: 400, naturalWidth: 1200, naturalHeight: 1600 });
        const ctl = attachImageZoomPan(stage, img);

        ctl.toggleZoom(200, 300);
        expect(ctl.getScale()).toBeCloseTo(4, 2);

        // Further zoom can go above 4x (up to 8x = nativeScale * 2), clamped below 8192/400 = 20.48
        ctl.zoomTo(100);
        expect(ctl.getScale()).toBeCloseTo(8, 2);

        ctl.toggleZoom();
        expect(ctl.getScale()).toBe(1);
        ctl.destroy();
    });
});

describe('openImageLightbox and run-panel integration', () => {
    beforeEach(() => {
        if (!globalThis.CSS || typeof globalThis.CSS.escape !== 'function') {
            globalThis.CSS = { escape: (value) => String(value).replace(/([^\w-])/g, '\\$1') };
        }
    });

    afterEach(() => {
        document.body.innerHTML = '';
        document.head.querySelectorAll('#luker-image-lightbox-css').forEach(el => el.remove());
    });

    test('opens a fitted lightbox dialog with toolbar zoom, keyboard zoom, and Escape close', () => {
        const handle = openImageLightbox({ src: '/user/images/harbor.png', alt: 'Harbor scene' });
        expect(handle).not.toBeNull();
        expect(document.querySelector('dialog.luker-image-lightbox')).toBe(handle.dlg);
        expect(handle.img.getAttribute('src')).toBe('/user/images/harbor.png');
        expect(handle.zoomPan.getScale()).toBe(1);

        const zoomInBtn = handle.dlg.querySelector('[data-action="zoom-in"]');
        const zoomOutBtn = handle.dlg.querySelector('[data-action="zoom-out"]');
        const zoomResetBtn = handle.dlg.querySelector('[data-action="zoom-reset"]');
        expect(zoomOutBtn.disabled).toBe(true);
        expect(zoomResetBtn.disabled).toBe(true);
        expect(zoomResetBtn.textContent).toBe('100%');

        zoomInBtn.click();
        expect(handle.zoomPan.getScale()).toBeCloseTo(1.35, 2);
        expect(zoomOutBtn.disabled).toBe(false);
        expect(zoomResetBtn.textContent).toBe('135%');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
        expect(handle.zoomPan.getScale()).toBeGreaterThan(1.7);

        zoomResetBtn.click();
        expect(handle.zoomPan.getScale()).toBe(1);
        expect(zoomResetBtn.textContent).toBe('100%');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.querySelector('dialog.luker-image-lightbox')).toBeNull();
    });

    test('run panel and dock image links open in-page lightbox on plain click and allow Ctrl-click navigation', () => {
        const store = createRunStore();
        const panel = createRunPanel({
            store,
            t: s => s,
            idPrefix: 'lb-test-panel',
            autoOpen: true,
            keepOpenKinds: ['image'],
        });
        try {
            panel.init();
            const runId = store.startRun({ mode: 'image' });
            const roundId = store.appendRound({ runId, round: { id: 'r1', label: 'Generation #1' } });
            const secId = store.ensureSection({ runId, roundId, section: { id: 'img', kind: 'image', title: 'Image' } });
            store.setSectionStatus({ runId, roundId, sectionId: secId, status: 'done', meta: { imageUrl: '/user/images/run-1.png' } });

            const link = document.querySelector('#lb-test-panel a.section-image-link');
            expect(link).not.toBeNull();

            // Ctrl+click does not open lightbox or prevent default browser tab navigation
            const ctrlClick = new MouseEvent('click', { button: 0, ctrlKey: true, bubbles: true, cancelable: true });
            link.dispatchEvent(ctrlClick);
            expect(ctrlClick.defaultPrevented).toBe(false);
            expect(document.querySelector('dialog.luker-image-lightbox')).toBeNull();

            // Plain primary click prevents new-window navigation and opens in-page lightbox
            const plainClick = new MouseEvent('click', { button: 0, bubbles: true, cancelable: true });
            link.dispatchEvent(plainClick);
            expect(plainClick.defaultPrevented).toBe(true);
            const dlg = document.querySelector('dialog.luker-image-lightbox');
            expect(dlg).not.toBeNull();
            expect(dlg.querySelector('img.luker-img-lb-img').getAttribute('src')).toBe('/user/images/run-1.png');
            dlg.querySelector('.luker-img-lb-close').click();
            expect(document.querySelector('dialog.luker-image-lightbox')).toBeNull();

            // Dock step image link opens the same in-page lightbox
            const list = renderSections([{ kind: 'image', title: 'Dock Image', status: 'done', meta: { imageUrl: '/user/images/dock-1.png' } }]);
            document.body.appendChild(list);
            const dockLink = list.querySelector('a.rp-step-image-link');
            const dockClick = new MouseEvent('click', { button: 0, bubbles: true, cancelable: true });
            dockLink.dispatchEvent(dockClick);
            expect(dockClick.defaultPrevented).toBe(true);
            const dockDlg = document.querySelector('dialog.luker-image-lightbox');
            expect(dockDlg?.querySelector('img.luker-img-lb-img')?.getAttribute('src')).toBe('/user/images/dock-1.png');
            dockDlg?.querySelector('.luker-img-lb-close')?.click();
        } finally {
            panel.destroy();
        }

        expect(isPlainPrimaryClick({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })).toBe(true);
        expect(isPlainPrimaryClick({ button: 1, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false })).toBe(false);
    });
});
