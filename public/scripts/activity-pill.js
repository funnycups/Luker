/** Shared placement and activation ownership for compact activity buttons. */
// Stroke icons per state, drawn in the pill's tone color.
const ICONS = {
    loading: '<path d="M20 11a8 8 0 0 0-14.9-3.5M4 4v4h4M4 13a8 8 0 0 0 14.9 3.5M20 20v-4h-4"/>',
    attention: '<path d="M12 4 2.5 20h19zM12 10v4M12 17h.01"/>',
    error: '<path d="M6 6l12 12M18 6 6 18"/>',
    unknown: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>',
    done: '<path d="m5 12 5 5 9-10"/>',
};
let host = null;
let stylesheet = null;
let layoutObserver = null;
let layoutFrame = 0;
let lastTop = '';
let lastHeight = '';
const owners = new Set();

function setTextInPlace(element, value) {
    const text = String(value ?? '');
    if (element.childNodes.length === 1 && element.firstChild.nodeType === Node.TEXT_NODE) {
        if (element.firstChild.nodeValue !== text) {
            element.firstChild.nodeValue = text;
        }
        return;
    }
    if (element.textContent !== text) {
        element.textContent = text;
    }
}

function topBarElement() {
    return document.querySelector('#top-settings-holder') || document.querySelector('#top-bar');
}

function applyPlacement() {
    layoutFrame = 0;
    if (!host || host.hidden) return;
    const rect = topBarElement()?.getBoundingClientRect?.();
    const top = `${rect && Number.isFinite(rect.bottom) ? Math.max(0, rect.bottom + 4) : 0}px`;
    const height = `${host.getBoundingClientRect?.().height || host.offsetHeight || 32}px`;
    const root = document.documentElement;
    if (top !== lastTop) {
        lastTop = top;
        root.style.setProperty('--activity-pill-top', top);
    }
    if (height !== lastHeight) {
        lastHeight = height;
        root.style.setProperty('--activity-pill-host-height', height);
    }
}

function schedulePlacement() {
    if (layoutFrame) return;
    const schedule = typeof requestAnimationFrame === 'function'
        ? callback => requestAnimationFrame(callback)
        : callback => setTimeout(callback, 0);
    layoutFrame = schedule(applyPlacement);
}

function cancelPlacement() {
    if (!layoutFrame) return;
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(layoutFrame);
    else clearTimeout(layoutFrame);
    layoutFrame = 0;
}

function releaseLayout() {
    cancelPlacement();
    layoutObserver?.disconnect();
    layoutObserver = null;
    if (typeof window !== 'undefined') {
        window.removeEventListener('resize', schedulePlacement);
        window.visualViewport?.removeEventListener('resize', schedulePlacement);
    }
    document.body?.classList.remove('activity-pill-visible');
    const root = document.documentElement;
    root.style.removeProperty('--activity-pill-top');
    root.style.removeProperty('--activity-pill-host-height');
    lastTop = '';
    lastHeight = '';
}

function updateHost() {
    if (!host) return;
    const wasVisible = !host.hidden;
    const visible = [...owners].some(element => !element.hidden);
    if (wasVisible !== visible) {
        host.hidden = !visible;
        document.body?.classList.toggle('activity-pill-visible', visible);
    }
    if (!visible) return;
    if (!wasVisible) {
        schedulePlacement();
    }
}

export function createActivityPill({ id, className = '', onOpen, onError }) {
    if (!host) {
        stylesheet = document.createElement('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = '/css/activity-pill.css';
        document.head.appendChild(stylesheet);
        host = document.createElement('div');
        host.className = 'activity-pill-host';
        host.hidden = true;
        document.body.appendChild(host);
        if (typeof window !== 'undefined') {
            window.addEventListener('resize', schedulePlacement);
            window.visualViewport?.addEventListener('resize', schedulePlacement);
        }
        if (typeof ResizeObserver === 'function') {
            layoutObserver = new ResizeObserver(schedulePlacement);
            layoutObserver.observe(host);
            const topBar = topBarElement();
            if (topBar) layoutObserver.observe(topBar);
        }
    }
    const element = document.createElement('button');
    element.type = 'button';
    element.id = id;
    element.className = `activity-pill ${className}`.trim();
    element.hidden = true;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'activity-pill-icon');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'activity-pill-label';
    // Secondary detail such as elapsed time; decorative, the label carries the meaning.
    const meta = document.createElement('span');
    meta.className = 'activity-pill-meta';
    meta.setAttribute('aria-hidden', 'true');
    meta.hidden = true;
    const progress = document.createElement('span');
    progress.className = 'activity-pill-progress';
    progress.setAttribute('role', 'progressbar');
    progress.hidden = true;
    element.append(icon, label, meta, progress);
    host.appendChild(element);
    owners.add(element);

    let activating = false;
    let destroyed = false;
    function activate() {
        if (activating || destroyed) return;
        activating = true;
        // Attach rejection observation in the same turn as activation, and
        // retain ownership until the caller's actual surface closes.
        Promise.resolve().then(() => {
            if (!destroyed) return onOpen();
        }).catch(onError).finally(() => { activating = false; });
    }
    element.addEventListener('click', activate);

    function update({ visible, text, tone, loading, detail = '' }) {
        if (destroyed) return;
        const nextHidden = !visible;
        if (element.hidden !== nextHidden) element.hidden = nextHidden;
        setTextInPlace(label, text);
        setTextInPlace(meta, detail);
        const nextMetaHidden = !detail;
        if (meta.hidden !== nextMetaHidden) meta.hidden = nextMetaHidden;
        if (element.title !== text) element.title = text;
        if (element.getAttribute('aria-label') !== text) element.setAttribute('aria-label', text);
        if (element.dataset.tone !== tone) element.dataset.tone = tone;
        const iconName = loading ? 'loading' : ICONS[tone] ? tone : 'done';
        if (icon.dataset.name !== iconName) {
            icon.dataset.name = iconName;
            icon.innerHTML = ICONS[iconName];
        }
        icon.classList.toggle('activity-pill-spin', Boolean(loading));
        const nextProgressHidden = !loading;
        if (progress.hidden !== nextProgressHidden) progress.hidden = nextProgressHidden;
        if (progress.getAttribute('aria-label') !== text) progress.setAttribute('aria-label', text);
        updateHost();
    }

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        element.removeEventListener('click', activate);
        element.remove();
        owners.delete(element);
        if (owners.size) updateHost();
        else {
            releaseLayout();
            host.remove();
            stylesheet.remove();
            host = null;
            stylesheet = null;
        }
    }
    return { element, update, destroy };
}
