// SPDX-License-Identifier: AGPL-3.0-or-later
//
// In-page zoomable image lightbox built on the shared native <dialog> helper
// (`popup-dialog.js`) and continuous zoom/pan controller (`image-zoom-pan.js`).

import { openNativePopupDialog, getTopmostNativePopupDialog } from './popup-dialog.js';
import { attachImageZoomPan } from './image-zoom-pan.js';
import { translate } from '../i18n.js';
import { findLoadedStylesheetLink, resolvePublicAssetUrl } from '../util/asset-url.js';
import { stripImageVariantParams } from '../util/image-variant-url.js';

const LIGHTBOX_CSS_ID = 'luker-image-lightbox-css';
const ZOOM_STEP_FACTOR = 1.35;

function ensureLightboxStylesheet(doc) {
    if (!doc?.head) return;
    if (doc.getElementById(LIGHTBOX_CSS_ID) || findLoadedStylesheetLink(doc, 'css/image-lightbox.css')) {
        return;
    }
    const link = doc.createElement('link');
    link.id = LIGHTBOX_CSS_ID;
    link.rel = 'stylesheet';
    link.href = resolvePublicAssetUrl('css/image-lightbox.css');
    doc.head.appendChild(link);
}

/**
 * Returns true for unmodified primary mouse/touch activation clicks so middle-
 * click and Ctrl/Cmd-click on `<a>` wrappers still perform native tab opens.
 *
 * @param {MouseEvent} event
 * @returns {boolean}
 */
export function isPlainPrimaryClick(event) {
    if (!event) return false;
    return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * Formats a zoom multiplier as an integer percentage string (e.g. `1.85` -> `"185%"`).
 *
 * @param {number} scale
 * @returns {string}
 */
export function formatZoomPercent(scale) {
    const pct = Math.round((Number.isFinite(scale) && scale > 0 ? scale : 1) * 100);
    return `${pct}%`;
}

/**
 * Creates a compact zoom-reset badge button suitable for overlaying on image
 * preview stages (stays hidden while at 100% fit scale).
 *
 * @param {{
 *   onReset: () => void,
 *   translate?: (text: string) => string,
 *   doc?: Document,
 * }} options
 * @returns {{ el: HTMLButtonElement, update: (state: { scale: number, zoomed: boolean }) => void }}
 */
export function createZoomResetBadge({
    onReset,
    translate: tr = translate,
    doc = globalThis.document,
}) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'luker-img-zoom-badge';
    btn.hidden = true;
    const resetLabel = tr('Reset zoom');
    btn.title = resetLabel;
    btn.setAttribute('aria-label', resetLabel);
    btn.textContent = '100%';
    btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onReset();
    });
    return {
        el: btn,
        update({ scale, zoomed }) {
            btn.hidden = !zoomed;
            btn.textContent = formatZoomPercent(scale);
        },
    };
}

/**
 * Opens an in-page zoomable image lightbox dialog fitted cleanly to the
 * viewport, supporting pinch-to-zoom, wheel zoom, drag pan, and toolbar controls.
 *
 * @param {{
 *   src: string,
 *   alt?: string,
 *   caption?: string,
 *   translate?: (text: string) => string,
 *   host?: HTMLElement | null,
 *   onClose?: (() => void) | null,
 * }} options
 * @returns {{
 *   dlg: HTMLDialogElement,
 *   stage: HTMLDivElement,
 *   img: HTMLImageElement,
 *   zoomPan: ReturnType<typeof attachImageZoomPan>,
 *   close: () => boolean,
 * } | null}
 */
export function openImageLightbox({
    src,
    alt = '',
    caption = '',
    translate: tr = translate,
    host = null,
    onClose = null,
} = {}) {
    const rawUrl = String(src || '').trim();
    if (!rawUrl) return null;
    const url = stripImageVariantParams(rawUrl);

    const targetHost = host || globalThis.document?.body;
    const doc = targetHost?.ownerDocument || globalThis.document;
    if (!doc) return null;

    ensureLightboxStylesheet(doc);

    const previewLabel = tr('Image preview');
    const closeLabel = tr('Close');
    const zoomInLabel = tr('Zoom in');
    const zoomOutLabel = tr('Zoom out');
    const resetZoomLabel = tr('Reset zoom');

    const root = doc.createElement('div');
    root.className = 'luker-img-lb';

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'luker-img-lb-close';
    closeBtn.title = closeLabel;
    closeBtn.setAttribute('aria-label', closeLabel);
    closeBtn.textContent = '✕';

    const stage = doc.createElement('div');
    stage.className = 'luker-img-lb-stage';

    const img = doc.createElement('img');
    img.className = 'luker-img-lb-img';
    img.src = url;
    img.alt = String(alt || caption || previewLabel);
    img.draggable = false;
    stage.appendChild(img);

    const toolbar = doc.createElement('div');
    toolbar.className = 'luker-img-lb-toolbar';

    const zoomOutBtn = doc.createElement('button');
    zoomOutBtn.type = 'button';
    zoomOutBtn.className = 'luker-img-lb-btn';
    zoomOutBtn.dataset.action = 'zoom-out';
    zoomOutBtn.title = zoomOutLabel;
    zoomOutBtn.setAttribute('aria-label', zoomOutLabel);
    zoomOutBtn.textContent = '−';

    const zoomResetBtn = doc.createElement('button');
    zoomResetBtn.type = 'button';
    zoomResetBtn.className = 'luker-img-lb-btn luker-img-lb-scale';
    zoomResetBtn.dataset.action = 'zoom-reset';
    zoomResetBtn.title = resetZoomLabel;
    zoomResetBtn.setAttribute('aria-label', resetZoomLabel);
    zoomResetBtn.textContent = '100%';

    const zoomInBtn = doc.createElement('button');
    zoomInBtn.type = 'button';
    zoomInBtn.className = 'luker-img-lb-btn';
    zoomInBtn.dataset.action = 'zoom-in';
    zoomInBtn.title = zoomInLabel;
    zoomInBtn.setAttribute('aria-label', zoomInLabel);
    zoomInBtn.textContent = '+';

    toolbar.append(zoomOutBtn, zoomResetBtn, zoomInBtn);

    root.append(closeBtn, stage, toolbar);

    const captionText = String(caption || '').trim();
    if (captionText) {
        const captionEl = doc.createElement('div');
        captionEl.className = 'luker-img-lb-caption';
        captionEl.textContent = captionText;
        root.appendChild(captionEl);
    }

    let cleanedUp = false;
    let zoomPan = null;
    let dialogHandle = null;

    const onKeydown = (event) => {
        if (!dialogHandle || dialogHandle.isClosed()) return;
        if (getTopmostNativePopupDialog() !== dialogHandle.dlg) return;
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key === '+' || event.key === '=') {
            event.preventDefault();
            zoomPan?.zoomBy(ZOOM_STEP_FACTOR);
        } else if (event.key === '-' || event.key === '_') {
            event.preventDefault();
            zoomPan?.zoomBy(1 / ZOOM_STEP_FACTOR);
        } else if (event.key === '0') {
            event.preventDefault();
            zoomPan?.reset();
        }
    };

    const handleClose = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        doc.removeEventListener('keydown', onKeydown);
        zoomPan?.destroy();
        img.src = '';
        img.removeAttribute('src');
        onClose?.();
    };

    dialogHandle = openNativePopupDialog({
        content: root,
        className: 'luker-image-lightbox',
        ariaLabel: previewLabel,
        host: targetHost,
        closeOnBackdropClick: true,
        onClose: handleClose,
    });

    const syncControls = ({ scale, zoomed }) => {
        zoomResetBtn.textContent = formatZoomPercent(scale);
        zoomOutBtn.disabled = !zoomed;
        zoomResetBtn.disabled = !zoomed;
    };

    zoomPan = attachImageZoomPan(stage, img, {
        zoomedClass: 'is-zoomed',
        stopClickPropagation: true,
        onChange: syncControls,
    });

    closeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        dialogHandle.close();
    });

    zoomOutBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        zoomPan.zoomBy(1 / ZOOM_STEP_FACTOR);
    });

    zoomResetBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        zoomPan.reset();
    });

    zoomInBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        zoomPan.zoomBy(ZOOM_STEP_FACTOR);
    });

    // Tapping empty stage space outside the image closes the lightbox, unless a
    // pinch or drag gesture just ended.
    stage.addEventListener('click', (event) => {
        if (event.target !== stage) return;
        if (zoomPan.consumeRecentGesture()) return;
        dialogHandle.close();
    });

    doc.addEventListener('keydown', onKeydown);

    return {
        dlg: dialogHandle.dlg,
        stage,
        img,
        zoomPan,
        close: () => dialogHandle.close(),
    };
}
