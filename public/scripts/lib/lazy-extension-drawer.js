// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups

/**
 * Lazy mounting helper for collapsed built-in extension settings drawers.
 *
 * Keeps startup DOM minimal by mounting only an empty `.inline-drawer` shell
 * and deferring template rendering, control population, and event wiring until
 * the first expand (or explicit `ensureMounted()` call).
 */

const DEFAULT_ICON_CLASS = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
const ALLOWED_TITLE_TAGS = new Set(['b', 'strong', 'span']);

/**
 * Creates a pure, single-flight lazy mount controller.
 *
 * - Concurrent calls while mounting share the same in-flight promise.
 * - After a successful mount, subsequent calls resolve immediately without
 *   invoking `mountFn` again.
 * - If `mountFn` throws or rejects, the error propagates to callers and
 *   `isMounted()` stays `false` so later attempts can retry cleanly.
 *
 * @param {(...args: any[]) => Promise<any> | any} mountFn
 * @returns {{
 *   isMounted: () => boolean,
 *   isMounting: () => boolean,
 *   ensureMounted: (...args: any[]) => Promise<void>,
 * }}
 */
export function createLazyMountController(mountFn) {
    if (typeof mountFn !== 'function') {
        throw new TypeError('lazy-extension-drawer: mountFn must be a function');
    }

    let mounted = false;
    /** @type {Promise<void> | null} */
    let pendingPromise = null;

    const isMounted = () => mounted;
    const isMounting = () => pendingPromise !== null;

    const ensureMounted = (...args) => {
        if (mounted) {
            return Promise.resolve();
        }
        if (pendingPromise !== null) {
            return pendingPromise;
        }

        let settled = false;
        const run = (async () => {
            try {
                await mountFn(...args);
                mounted = true;
            } finally {
                settled = true;
                pendingPromise = null;
            }
        })();

        if (!settled) {
            pendingPromise = run;
        }
        return run;
    };

    return {
        isMounted,
        isMounting,
        ensureMounted,
    };
}

/**
 * Extracts and appends the body of a rendered settings drawer into
 * `contentHost`, unwrapping any redundant outer `.inline-drawer` wrapper so
 * expanding never nests a second collapsible drawer inside the lazy shell.
 *
 * Sibling nodes placed alongside `.inline-drawer` inside the template root
 * (such as hidden file-upload `<form>` elements) are moved into `shellEl`
 * after the shell's `.inline-drawer`.
 *
 * @param {string | Element | DocumentFragment} htmlOrNode
 * @param {HTMLElement} contentHost
 * @param {{ shellEl?: HTMLElement | null }} [options]
 * @returns {void}
 */
export function unwrapRenderedDrawerHtml(htmlOrNode, contentHost, { shellEl = null } = {}) {
    if (!contentHost || typeof contentHost.appendChild !== 'function') {
        throw new TypeError('lazy-extension-drawer: contentHost must be an Element');
    }

    const doc = contentHost.ownerDocument;
    /** @type {Element | DocumentFragment} */
    let sourceContainer;

    if (typeof htmlOrNode === 'string') {
        const tpl = doc.createElement('template');
        tpl.innerHTML = htmlOrNode;
        sourceContainer = tpl.content;
    } else if (htmlOrNode && typeof htmlOrNode === 'object' && 'childNodes' in htmlOrNode) {
        sourceContainer = htmlOrNode;
    } else {
        throw new TypeError('lazy-extension-drawer: htmlOrNode must be an HTML string, Element, or DocumentFragment');
    }

    /** @type {Element | null} */
    let outerWrapper = null;
    /** @type {Element | null} */
    let renderedDrawer = null;

    if (sourceContainer.nodeType === 1 /* ELEMENT_NODE */) {
        const el = /** @type {Element} */ (sourceContainer);
        if (el.classList?.contains('inline-drawer')) {
            renderedDrawer = el;
        } else {
            outerWrapper = el;
            renderedDrawer = el.querySelector(':scope > .inline-drawer');
        }
    } else {
        const elementChildren = Array.from(sourceContainer.children || []);
        if (elementChildren.length === 1) {
            const onlyChild = elementChildren[0];
            if (onlyChild.classList?.contains('inline-drawer')) {
                renderedDrawer = onlyChild;
            } else {
                outerWrapper = onlyChild;
                renderedDrawer = onlyChild.querySelector(':scope > .inline-drawer');
            }
        }
    }

    const renderedContent = renderedDrawer?.querySelector(':scope > .inline-drawer-content') || null;
    if (renderedDrawer && renderedContent) {
        while (renderedContent.firstChild) {
            contentHost.appendChild(renderedContent.firstChild);
        }

        if (outerWrapper) {
            const siblingHost = shellEl || contentHost;
            for (const child of Array.from(outerWrapper.children)) {
                if (child === renderedDrawer) {
                    continue;
                }
                siblingHost.appendChild(child);
            }
        }
        return;
    }

    if (sourceContainer.nodeType === 1) {
        contentHost.appendChild(sourceContainer);
        return;
    }

    while (sourceContainer.firstChild) {
        contentHost.appendChild(sourceContainer.firstChild);
    }
}

/**
 * Mounts a minimal collapsed `.inline-drawer` shell into `container` and
 * defers mounting its real settings body until first expand or explicit
 * `ensureMounted()` call.
 *
 * @param {object} options
 * @param {Element | string} options.container - Host element or CSS selector.
 * @param {string} [options.drawerId] - Optional `id` set on the outer shell wrapper element.
 * @param {string} [options.wrapperClass] - Optional `className` set on the outer shell wrapper element.
 * @param {string} options.title - Fallback drawer header title text.
 * @param {string} [options.titleI18n] - Optional `data-i18n` key for the drawer header title.
 * @param {'b' | 'strong' | 'span'} [options.titleTag='b'] - Element tag for the drawer header title.
 * @param {string} [options.iconClass] - Optional icon class list for `.inline-drawer-icon`.
 * @param {(contentHost: HTMLElement, context: { shellEl: HTMLElement, drawerEl: HTMLElement, contentHost: HTMLElement }) => Promise<void> | void} options.mountContent
 * @returns {{
 *   isMounted: () => boolean,
 *   ensureMounted: () => Promise<void>,
 *   shellEl: HTMLElement,
 *   drawerEl: HTMLElement,
 *   contentHost: HTMLElement,
 * }}
 */
export function mountLazyExtensionDrawer({
    container,
    drawerId = '',
    wrapperClass = '',
    title = '',
    titleI18n = '',
    titleTag = 'b',
    iconClass = DEFAULT_ICON_CLASS,
    mountContent,
}) {
    const containerEl = typeof container === 'string'
        ? document.querySelector(container)
        : container;

    if (!containerEl || typeof containerEl.appendChild !== 'function') {
        throw new TypeError(`lazy-extension-drawer: container not found (${String(container)})`);
    }
    if (typeof mountContent !== 'function') {
        throw new TypeError('lazy-extension-drawer: mountContent must be a function');
    }

    const doc = containerEl.ownerDocument;
    const resolvedTitleTag = ALLOWED_TITLE_TAGS.has(titleTag) ? titleTag : 'b';

    const shellEl = doc.createElement('div');
    if (drawerId) {
        shellEl.id = drawerId;
    }
    if (wrapperClass) {
        shellEl.className = wrapperClass;
    }

    const drawerEl = doc.createElement('div');
    drawerEl.className = 'inline-drawer';

    const toggleEl = doc.createElement('div');
    toggleEl.className = 'inline-drawer-toggle inline-drawer-header';

    const titleEl = doc.createElement(resolvedTitleTag);
    if (titleI18n) {
        titleEl.setAttribute('data-i18n', titleI18n);
    }
    titleEl.textContent = String(title ?? '');

    const iconEl = doc.createElement('div');
    iconEl.className = iconClass || DEFAULT_ICON_CLASS;

    const contentHost = doc.createElement('div');
    contentHost.className = 'inline-drawer-content';

    toggleEl.appendChild(titleEl);
    toggleEl.appendChild(iconEl);
    drawerEl.appendChild(toggleEl);
    drawerEl.appendChild(contentHost);
    shellEl.appendChild(drawerEl);
    containerEl.appendChild(shellEl);

    const controller = createLazyMountController(async () => {
        try {
            await mountContent(contentHost, { shellEl, drawerEl, contentHost });
        } catch (error) {
            contentHost.replaceChildren();
            for (const sibling of Array.from(shellEl.children)) {
                if (sibling !== drawerEl) {
                    sibling.remove();
                }
            }
            throw error;
        }
    });

    let clickMountInFlight = false;

    toggleEl.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.classList.contains('text_pole')) {
            return;
        }
        if (controller.isMounted()) {
            return;
        }

        // Hold the native global `.inline-drawer-toggle` handler until the
        // template is mounted so slideToggle animates with real content height
        // and autoSetHeight textareas measure after insertion.
        event.stopPropagation();

        if (clickMountInFlight) {
            return;
        }

        clickMountInFlight = true;
        void controller.ensureMounted()
            .then(() => {
                clickMountInFlight = false;
                if (iconEl.classList.contains('down')) {
                    toggleEl.click();
                }
            })
            .catch((error) => {
                clickMountInFlight = false;
                console.error('[lazy-extension-drawer] Failed to mount extension settings drawer:', error);
            });
    });

    drawerEl.addEventListener('inline-drawer-toggle', () => {
        if (controller.isMounted() || clickMountInFlight) {
            return;
        }
        const isOpening = iconEl.classList.contains('up') || contentHost.style.display === 'block';
        if (!isOpening) {
            return;
        }
        void controller.ensureMounted().catch((error) => {
            console.error('[lazy-extension-drawer] Failed to mount extension settings drawer:', error);
        });
    });

    return {
        isMounted: controller.isMounted,
        ensureMounted: () => controller.ensureMounted(),
        shellEl,
        drawerEl,
        contentHost,
    };
}
