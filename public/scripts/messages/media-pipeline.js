// SPDX-License-Identifier: AGPL-3.0-or-later

import { debounce_timeout, MEDIA_DISPLAY, MEDIA_TYPE, SCROLL_BEHAVIOR } from '../constants.js';
import { t } from '../i18n.js';
import {
    applyCodeBlockWrapState,
    CODE_WRAP_ATTR,
    isCodeBlockWrapped,
    shouldSoftWrapCodeBlock,
} from '../lib/code-block-wrap.js';
import { encodeRelativeMediaUrl } from '../lib/media-inlining.js';
import {
    buildDisplayImageUrl,
    isVariantEligibleImageUrl,
    stripImageVariantParams,
} from '../util/image-variant-url.js';

export const MESSAGE_MEDIA_SELECTOR = '.mes_text img, .mes_text video, .mes_media_wrapper img, .mes_media_wrapper video';
export const MESSAGE_MEDIA_LAZY_ROOT_MARGIN = '200px 0px';
// Keep decoded RGBA bitmaps resident across 2.5 scroll viewports above and below
// the visible chat window so fast scrolling stays smooth while older offscreen
// chat images release decoded bitmap memory.
export const MESSAGE_MEDIA_HIBERNATION_ROOT_MARGIN = '250% 0px';

const NON_HIBERNATABLE_SCHEME_RE = /^(?:blob|data):/i;
// Typical narrow mobile viewport width used only when #chat and window report
// no positive layout width yet (e.g. detached/hidden container during first render).
const FALLBACK_CHAT_VIEWPORT_CSS_WIDTH = 480;

const CODE_WRAP_ICON_SVG = '<svg class="code-action-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h11"/><path d="M2.5 8h8a2.25 2.25 0 0 1 0 4.5H8.5"/><path d="M10.25 10.75L8.25 12.5l2 1.75"/><path d="M2.5 12.5h3.25"/></svg>';
/**
 * Ensures that the message media properties are arrays, adding getters/setters for single media items.
 * @param {object} mes Message object
 */
export function ensureMessageMediaIsArray(mes) {
    /**
     * Determines if a property of an object is a plain property (not a getter/setter or non-enumerable).
     * @param {object} obj Object to check
     * @param {string} name Property name
     * @returns {boolean} True if the property is a plain property, false otherwise
     */
    function isPlainObjectProperty(obj, name) {
        const hasProperty = Object.hasOwn(obj, name);
        if (hasProperty) {
            const descriptor = Object.getOwnPropertyDescriptor(obj, name);
            return descriptor && descriptor.enumerable && descriptor.configurable && descriptor.writable;
        }
        return false;
    }

    /**
     * Determines if a property of an object is a getter (not a plain property).
     * @param {object} obj Object to check
     * @param {string} name Property name
     * @returns {boolean} True if the property is a getter, false otherwise
     */
    function isGetterObjectProperty(obj, name) {
        const hasProperty = Object.hasOwn(obj, name);
        if (hasProperty) {
            const descriptor = Object.getOwnPropertyDescriptor(obj, name);
            return descriptor && typeof descriptor.get === 'function';
        }
        return false;
    }

    /**
     * Adds a plain property to an object that wraps around an array property.
     * @param {object} obj Object to add property to
     * @param {string} plainProperty Plain property name
     * @param {string} arrayProperty Array property to back the plain property
     * @param {(value: any) => boolean} [filterFn] Optional filter function to apply when getting/setting the plain property
     * @param {(value: any) => any} [mapFn] Optional map function to apply when getting/setting the plain property
     */
    function addArrayAutoWrapper(obj, plainProperty, arrayProperty, filterFn = () => true, mapFn = (item) => item) {
        // If the plain property is already a getter, do nothing.
        const hasGetterProperty = isGetterObjectProperty(obj, plainProperty);
        if (hasGetterProperty) {
            return;
        }

        // Define the plain property as a getter/setter that wraps around the array property.
        Object.defineProperty(obj, plainProperty, {
            // Getting the plain property returns the first item in the array property, or undefined if the array is empty.
            get: function () {
                console.trace(`Attempting to GET an array-wrapped property '${plainProperty}'. Use the array property '${arrayProperty}' instead.`);
                const array = Array.isArray(this[arrayProperty]) ? this[arrayProperty].filter(filterFn).map(mapFn) : [];
                return array.length > 0 ? array[0] : void 0;
            },
            // Setting the plain property is not supported, as it would be ambiguous.
            set: function () {
                console.trace(`Attempting to SET an array-wrapped property '${plainProperty}'. Use the array property '${arrayProperty}' instead.`);
            },
            // Exclude the property from JSON serialization and from being listed in for...in loops.
            enumerable: false,
            // Make the property non-configurable to prevent deletion or redefinition.
            configurable: false,
        });
    }

    /**
     * Migrates image swipes from a single image property to an array.
     * @param {object} obj Message extra object
     */
    function migrateMediaToArray(obj) {
        if (isPlainObjectProperty(obj, 'file')) {
            if (!Array.isArray(obj.files)) {
                obj.files = [];
            }
            const fileValue = obj.file;
            delete obj.file;
            if (fileValue) {
                obj.files.push(fileValue);
            }
        }

        if (Array.isArray(obj.image_swipes)) {
            if (!Array.isArray(obj.media)) {
                obj.media = [];
            }
            for (const swipe of obj.image_swipes) {
                if (swipe && typeof swipe === 'string') {
                    obj.media_display = MEDIA_DISPLAY.GALLERY;
                    obj.media.push({ type: MEDIA_TYPE.IMAGE, url: swipe });
                }
            }
            delete obj.image_swipes;
        }

        if (isPlainObjectProperty(obj, 'image')) {
            if (!Array.isArray(obj.media)) {
                obj.media = [];
            }
            const imageValue = obj.image;
            delete obj.image;
            if (imageValue && typeof imageValue === 'string') {
                obj.media.push({ type: MEDIA_TYPE.IMAGE, url: imageValue });
            }
            if (obj.media_display === MEDIA_DISPLAY.GALLERY) {
                const selectedIndex = obj.media.findIndex(item => item.url === imageValue);
                if (selectedIndex > -1) {
                    obj.media_index = selectedIndex;
                }
            }
            obj.media = obj.media.filter((v, i, a) => i === a.findIndex(item => item.url === v.url));
        }

        if (isPlainObjectProperty(obj, 'video')) {
            if (!Array.isArray(obj.media)) {
                obj.media = [];
            }
            const videoValue = obj.video;
            delete obj.video;
            if (videoValue && typeof videoValue === 'string') {
                obj.media.push({ type: MEDIA_TYPE.VIDEO, url: videoValue });
            }
        }
    }

    if (!mes || !mes.extra || typeof mes.extra !== 'object') {
        return;
    }

    migrateMediaToArray(mes.extra);
    addArrayAutoWrapper(mes.extra, 'file', 'files');
    addArrayAutoWrapper(mes.extra, 'image', 'media', (item) => item.type === MEDIA_TYPE.IMAGE, (item) => item.url);
    addArrayAutoWrapper(mes.extra, 'video', 'media', (item) => item.type === MEDIA_TYPE.VIDEO, (item) => item.url);
}

/**
 * Gets the media index for a message.
 * @param {object} mes Message object
 * @returns {number} Media index
 */
export function getMediaIndex(mes) {
    if (!Array.isArray(mes?.extra?.media)) {
        return 0;
    }
    const value = mes.extra?.media_index;
    if (isNaN(value) || value < 0 || value >= mes.extra.media.length) {
        return 0;
    }
    return value;
}

/**
 * Creates the message media pipeline controller owning lazy-load and mutation observers.
 * @param {object} host Host dependencies
 * @param {{ highlightElement: (element: Element) => void }} host.hljs Syntax highlighter instance
 * @param {new (audioEl: any, containerEl: any) => any} host.AudioPlayer Audio player constructor
 * @param {(text: string) => Promise<void>} host.copyText Clipboard copy helper
 * @param {(ms: number) => Promise<void>} host.delay Async delay helper
 * @param {(bytes: number) => string} host.humanFileSize File size formatter
 * @param {() => any} host.getPowerUser Live getter for power user settings
 * @param {() => any} host.getChatElement Live getter for chat container jQuery object
 */
export function createMessageMediaPipeline(host) {
    let messageMediaObserver = null;
    let observedLazyRoot = null;
    let messageMediaHibernationObserver = null;
    let observedHibernationRoot = null;
    let messageMediaMutationObserver = null;

    /**
     * Gets the media display setting for a message.
     * @param {object} mes Message object
     * @returns {MEDIA_DISPLAY} Media display setting
     */
    function getMediaDisplay(mes) {
        const value = mes?.extra?.media_display || host.getPowerUser().media_display || MEDIA_DISPLAY.LIST;
        return Object.values(MEDIA_DISPLAY).includes(value) ? value : MEDIA_DISPLAY.LIST;
    }

    /**
     * Determines whether lazy loading of message media should be used.
     * @returns {boolean}
     */
    function isMessageMediaLazyLoadEnabled() {
        return Boolean(host.getPowerUser().message_media_lazy_load && typeof globalThis.IntersectionObserver === 'function');
    }

    /**
     * Determines whether a media element opted out from core lazy loading.
     * @param {Element} element Media element
     * @returns {boolean}
     */
    function shouldSkipMessageMediaLazyLoad(element) {
        return Boolean(element.closest?.('[data-no-lazy-media]'));
    }

    /**
     * Determines whether an element resides inside an iframe context rather than
     * the main document.
     * @param {Element} element Media element
     * @returns {boolean}
     */
    function isInsideIframe(element) {
        if (element.closest?.('iframe')) {
            return true;
        }
        const ownerDoc = element.ownerDocument;
        if (ownerDoc && typeof document !== 'undefined' && ownerDoc !== document) {
            return true;
        }
        const ownerWin = ownerDoc?.defaultView;
        if (ownerWin && typeof globalThis.window !== 'undefined' && ownerWin !== globalThis.window) {
            return true;
        }
        return false;
    }

    /**
     * Resolves the current chat container display CSS width for variant bucketing.
     * @returns {number}
     */
    function getChatDisplayCssWidth() {
        const chatEl = host.getChatElement()?.get?.(0) || null;
        return chatEl?.clientWidth || globalThis.window?.innerWidth || FALLBACK_CHAT_VIEWPORT_CSS_WIDTH;
    }

    /**
     * Resolves the width-bucketed display URL for an eligible message image and
     * preserves the normalized original URL in `dataset.originalSrc` without
     * overwriting an existing value.
     * @param {HTMLImageElement} imageElement
     * @param {string} rawSource
     * @returns {string}
     */
    function resolveImageDisplaySource(imageElement, rawSource) {
        if (!rawSource || shouldSkipMessageMediaLazyLoad(imageElement) || isInsideIframe(imageElement)) {
            return rawSource;
        }
        if (!isVariantEligibleImageUrl(rawSource)) {
            return rawSource;
        }

        const originalUrl = stripImageVariantParams(rawSource);
        if (!imageElement.dataset.originalSrc) {
            imageElement.dataset.originalSrc = originalUrl;
        }

        return buildDisplayImageUrl(originalUrl, {
            maxCssWidth: getChatDisplayCssWidth(),
            dpr: globalThis.window?.devicePixelRatio || 1,
        });
    }

    /**
     * Restores any temporary inline aspect-ratio/width placeholder box applied
     * during offscreen bitmap hibernation.
     * @param {HTMLImageElement} imageElement
     */
    function clearHibernationPlaceholderBox(imageElement) {
        if (imageElement.dataset.lukerHibernatedBox !== '1') {
            return;
        }
        imageElement.style.aspectRatio = imageElement.dataset.lukerPrevAspectRatio || '';
        imageElement.style.width = imageElement.dataset.lukerPrevWidth || '';
        delete imageElement.dataset.lukerPrevAspectRatio;
        delete imageElement.dataset.lukerPrevWidth;
        delete imageElement.dataset.lukerHibernatedBox;
    }

    /**
     * Checks all four safety guards required before releasing an offscreen
     * image's decoded bitmap.
     * @param {HTMLImageElement} imageElement
     * @returns {boolean}
     */
    function canHibernateImage(imageElement) {
        if (!(imageElement instanceof HTMLImageElement) || !imageElement.isConnected) {
            return false;
        }
        if (shouldSkipMessageMediaLazyLoad(imageElement) || isInsideIframe(imageElement)) {
            return false;
        }
        if (imageElement.dataset.lukerHibernatedSrc || imageElement.dataset.lazyMediaSource) {
            return false;
        }
        const currentAttrSrc = imageElement.getAttribute('src');
        if (!currentAttrSrc) {
            return false;
        }
        if (NON_HIBERNATABLE_SCHEME_RE.test(currentAttrSrc) || NON_HIBERNATABLE_SCHEME_RE.test(imageElement.currentSrc || '')) {
            return false;
        }
        return Boolean(imageElement.complete && imageElement.naturalWidth > 0 && imageElement.naturalHeight > 0);
    }

    /**
     * Releases the browser's decoded RGBA bitmap for a far-offscreen image while
     * preserving layout geometry to prevent scroll jump.
     * @param {HTMLImageElement} imageElement
     */
    function hibernateOffscreenImage(imageElement) {
        if (!canHibernateImage(imageElement)) {
            return;
        }

        const currentSrc = imageElement.getAttribute('src');
        if (!currentSrc) {
            return;
        }

        if (imageElement.dataset.lukerHibernatedBox !== '1') {
            imageElement.dataset.lukerPrevAspectRatio = imageElement.style.aspectRatio || '';
            imageElement.dataset.lukerPrevWidth = imageElement.style.width || '';
            imageElement.dataset.lukerHibernatedBox = '1';

            if (!imageElement.style.aspectRatio) {
                imageElement.style.aspectRatio = `${imageElement.naturalWidth} / ${imageElement.naturalHeight}`;
            }
            if (!imageElement.style.width) {
                const rect = imageElement.getBoundingClientRect?.();
                if (rect && rect.width > 0) {
                    imageElement.style.width = `${Math.round(rect.width)}px`;
                }
            }
        }

        imageElement.dataset.lukerHibernatedSrc = currentSrc;
        imageElement.removeAttribute('src');
    }

    /**
     * Restores a hibernated image immediately once it re-enters the buffer zone.
     * @param {HTMLImageElement} imageElement
     */
    function restoreHibernatedImage(imageElement) {
        const hibernatedSrc = imageElement.dataset.lukerHibernatedSrc;
        if (!hibernatedSrc) {
            return;
        }

        delete imageElement.dataset.lukerHibernatedSrc;
        imageElement.setAttribute('src', hibernatedSrc);

        if (imageElement.dataset.lukerHibernatedBox === '1') {
            const releasePlaceholder = () => {
                if (!imageElement.dataset.lukerHibernatedSrc) {
                    clearHibernationPlaceholderBox(imageElement);
                }
            };
            if (imageElement.complete && imageElement.naturalWidth > 0) {
                releasePlaceholder();
            } else {
                imageElement.addEventListener('load', releasePlaceholder, { once: true });
                imageElement.addEventListener('error', releasePlaceholder, { once: true });
            }
        }
    }

    /**
     * Gets the shared wide-margin observer responsible for offscreen bitmap
     * hibernation and restoration when lazy loading is enabled.
     * @returns {IntersectionObserver|null}
     */
    function getMessageMediaHibernationObserver() {
        const IntersectionObserverCtor = globalThis.IntersectionObserver;
        if (!isMessageMediaLazyLoadEnabled() || typeof IntersectionObserverCtor !== 'function') {
            if (messageMediaHibernationObserver) {
                messageMediaHibernationObserver.disconnect();
                messageMediaHibernationObserver = null;
                observedHibernationRoot = null;
            }
            return null;
        }

        const chatRoot = host.getChatElement()?.get?.(0) || null;
        if (messageMediaHibernationObserver && observedHibernationRoot === chatRoot) {
            return messageMediaHibernationObserver;
        }

        if (messageMediaHibernationObserver) {
            messageMediaHibernationObserver.disconnect();
        }

        observedHibernationRoot = chatRoot;
        messageMediaHibernationObserver = new IntersectionObserverCtor((entries, activeObserver) => {
            for (const entry of entries) {
                const target = entry.target;
                if (!(target instanceof HTMLImageElement)) {
                    continue;
                }
                if (!target.isConnected) {
                    activeObserver.unobserve(target);
                    continue;
                }
                if (entry.isIntersecting) {
                    restoreHibernatedImage(target);
                } else {
                    hibernateOffscreenImage(target);
                }
            }
        }, {
            root: chatRoot,
            rootMargin: MESSAGE_MEDIA_HIBERNATION_ROOT_MARGIN,
            threshold: 0,
        });

        return messageMediaHibernationObserver;
    }

    /**
     * Registers an eligible connected image with the offscreen hibernation observer.
     * @param {HTMLImageElement} imageElement
     */
    function observeImageForHibernation(imageElement) {
        if (!imageElement.isConnected || shouldSkipMessageMediaLazyLoad(imageElement) || isInsideIframe(imageElement)) {
            return;
        }
        getMessageMediaHibernationObserver()?.observe(imageElement);
    }

    /**
     * Unobserves any managed media nodes detached from the chat DOM.
     * @param {Node} node
     */
    function unobserveRemovedMediaTree(node) {
        if (!(node instanceof Element)) {
            return;
        }
        if (!messageMediaObserver && !messageMediaHibernationObserver) {
            return;
        }
        for (const mediaEl of getMessageMediaTargets(node)) {
            messageMediaObserver?.unobserve(mediaEl);
            messageMediaHibernationObserver?.unobserve(mediaEl);
        }
    }

    /**
     * Disconnects all observers owned by this media pipeline instance.
     */
    function disconnectObservers() {
        messageMediaObserver?.disconnect();
        messageMediaObserver = null;
        observedLazyRoot = null;

        messageMediaHibernationObserver?.disconnect();
        messageMediaHibernationObserver = null;
        observedHibernationRoot = null;

        messageMediaMutationObserver?.disconnect();
        messageMediaMutationObserver = null;
    }

    /**
     * Applies low-priority loading hints to message media.
     * @param {HTMLImageElement|HTMLVideoElement} element Media element
     */
    function applyMessageMediaHints(element) {
        if (shouldSkipMessageMediaLazyLoad(element)) {
            if (element instanceof HTMLVideoElement) {
                element.preload = 'metadata';
            }
            return;
        }

        if (element instanceof HTMLImageElement) {
            element.loading = 'lazy';
            element.decoding = 'async';
            element.setAttribute('fetchpriority', 'low');
            return;
        }

        if (element instanceof HTMLVideoElement) {
            element.preload = 'none';
        }
    }

    /**
     * Activates a deferred media element by assigning its real source.
     * @param {Element} target Deferred media element
     */
    function activateDeferredMessageMedia(target) {
        const isImage = target instanceof HTMLImageElement;
        const isVideo = target instanceof HTMLVideoElement;
        if (!isImage && !isVideo) {
            return;
        }

        const sourceUrl = target.dataset.lazyMediaSource;
        if (!sourceUrl) {
            return;
        }

        if (isImage) {
            const displaySource = resolveImageDisplaySource(target, sourceUrl);
            if (target.getAttribute('src') !== displaySource) {
                target.setAttribute('src', displaySource);
            }
            observeImageForHibernation(target);
        } else {
            target.preload = target.dataset.lazyMediaPreload || 'metadata';
            if (target.getAttribute('src') !== sourceUrl) {
                target.setAttribute('src', sourceUrl);
            }
            target.load();
        }

        target.dataset.lazyMediaActive = 'true';
        delete target.dataset.lazyMediaSource;
        delete target.dataset.lazyMediaPreload;

        if (messageMediaObserver) {
            messageMediaObserver.unobserve(target);
        }
    }

    /**
     * Gets the shared observer used for deferred message media.
     * @returns {IntersectionObserver|null}
     */
    function getMessageMediaObserver() {
        const IntersectionObserverCtor = globalThis.IntersectionObserver;
        if (typeof IntersectionObserverCtor !== 'function') {
            return null;
        }

        const chatRoot = host.getChatElement()?.get?.(0) || null;
        if (messageMediaObserver && observedLazyRoot === chatRoot) {
            return messageMediaObserver;
        }

        if (messageMediaObserver) {
            messageMediaObserver.disconnect();
        }

        observedLazyRoot = chatRoot;
        messageMediaObserver = new IntersectionObserverCtor((entries, activeObserver) => {
            for (const entry of entries) {
                if (!entry.target.isConnected) {
                    activeObserver.unobserve(entry.target);
                    continue;
                }
                if (entry.isIntersecting) {
                    activateDeferredMessageMedia(entry.target);
                }
            }
        }, {
            root: chatRoot,
            rootMargin: MESSAGE_MEDIA_LAZY_ROOT_MARGIN,
            threshold: 0.01,
        });

        return messageMediaObserver;
    }

    /**
     * Defers the loading of a message media element until it enters the viewport.
     * @param {HTMLImageElement|HTMLVideoElement} element Media element
     * @param {string} sourceUrl Media source URL
     */
    function deferMessageMediaLoad(element, sourceUrl) {
        element.dataset.lazyMediaSource = sourceUrl;
        delete element.dataset.lazyMediaActive;

        if (element instanceof HTMLImageElement) {
            delete element.dataset.lukerHibernatedSrc;
            clearHibernationPlaceholderBox(element);
            element.removeAttribute('src');
        } else {
            element.dataset.lazyMediaPreload = 'metadata';
            element.removeAttribute('src');
            element.load();
        }

        if (element.isConnected) {
            getMessageMediaObserver()?.observe(element);
        }
    }

    /**
     * Prepares a media element for eager or deferred loading.
     * @param {Element} target Media element
     * @param {object} [options]
     * @param {string} [options.sourceUrl] Explicit media source
     * @param {boolean} [options.preserveExistingSource=true] Keep already-assigned sources intact
     */
    function prepareMessageMediaElement(target, { sourceUrl, preserveExistingSource = true } = {}) {
        const isImage = target instanceof HTMLImageElement;
        const isVideo = target instanceof HTMLVideoElement;
        if (!isImage && !isVideo) {
            return;
        }

        applyMessageMediaHints(target);

        if (isImage && target.dataset.lukerHibernatedSrc && !sourceUrl) {
            if (!shouldSkipMessageMediaLazyLoad(target) && isMessageMediaLazyLoadEnabled()) {
                observeImageForHibernation(target);
                return;
            }
            restoreHibernatedImage(target);
        }

        const rawSource = sourceUrl
            || target.dataset.lazyMediaSource
            || (isImage ? target.dataset.src : '')
            || target.getAttribute('src')
            || target.currentSrc;
        if (!rawSource) {
            return;
        }

        const resolvedSource = isImage
            ? resolveImageDisplaySource(target, rawSource)
            : rawSource;

        if (isImage && target.dataset.src && !sourceUrl && !target.getAttribute('src')) {
            target.dataset.src = resolvedSource;
        }

        if (shouldSkipMessageMediaLazyLoad(target) || !isMessageMediaLazyLoadEnabled()) {
            if (!isMessageMediaLazyLoadEnabled() && messageMediaHibernationObserver) {
                messageMediaHibernationObserver.disconnect();
                messageMediaHibernationObserver = null;
                observedHibernationRoot = null;
            }
            activateDeferredMessageMedia(target);
            if (isImage) {
                delete target.dataset.lukerHibernatedSrc;
                clearHibernationPlaceholderBox(target);
                if (target.getAttribute('src') !== resolvedSource) {
                    target.setAttribute('src', resolvedSource);
                }
            } else {
                target.preload = 'metadata';
                if (target.getAttribute('src') !== resolvedSource) {
                    target.setAttribute('src', resolvedSource);
                }
                target.load();
            }
            return;
        }

        if (preserveExistingSource && (target.getAttribute('src') || target.currentSrc)) {
            if (isImage) {
                if (target.getAttribute('src') !== resolvedSource) {
                    target.setAttribute('src', resolvedSource);
                }
                observeImageForHibernation(target);
            }
            return;
        }

        deferMessageMediaLoad(target, resolvedSource);
    }

    /**
     * Gets all managed media elements within a message subtree.
     * @param {ParentNode | Element} root Root element
     * @returns {(HTMLImageElement|HTMLVideoElement)[]}
     */
    function getMessageMediaTargets(root) {
        const isElement = root instanceof Element;
        const isFragment = root instanceof DocumentFragment;
        if (!isElement && !isFragment) {
            return [];
        }

        const matches = [];
        if (isElement && root.matches(MESSAGE_MEDIA_SELECTOR)) {
            matches.push(root);
        }

        matches.push(...Array.from(root.querySelectorAll(MESSAGE_MEDIA_SELECTOR)));
        return matches.filter((element) => element instanceof HTMLImageElement || element instanceof HTMLVideoElement);
    }

    /**
     * Applies message media optimizations to an existing subtree.
     * @param {ParentNode | Element | null | undefined} root Root element
     * @param {object} [options]
     * @param {boolean} [options.preserveExistingSource=true] Keep already-assigned sources intact
     */
    function enhanceMessageMediaTree(root, { preserveExistingSource = true } = {}) {
        for (const element of getMessageMediaTargets(root)) {
            prepareMessageMediaElement(element, { preserveExistingSource });
        }
    }

    /**
     * Starts observing chat DOM mutations so plugin-added media at least receives lazy hints.
     */
    function ensureMessageMediaMutationObserver() {
        const MutationObserverCtor = globalThis.MutationObserver;
        if (messageMediaMutationObserver || typeof MutationObserverCtor !== 'function') {
            return;
        }

        const chatRoot = host.getChatElement().get(0);
        if (!chatRoot) {
            return;
        }

        messageMediaMutationObserver = new MutationObserverCtor((mutations) => {
            for (const mutation of mutations) {
                for (const node of mutation.removedNodes) {
                    unobserveRemovedMediaTree(node);
                }
                for (const node of mutation.addedNodes) {
                    if (node instanceof Element) {
                        enhanceMessageMediaTree(node, { preserveExistingSource: true });
                    }
                }
            }
        });

        messageMediaMutationObserver.observe(chatRoot, {
            childList: true,
            subtree: true,
        });
    }

    /**
     * Appends image or file to the message element.
     * @param {object} mes Message object
     * @param {any} messageElement Message element
     * @param {string} [scrollBehavior] Scroll behavior when adjusting scroll position
     */
    function appendMediaToMessage(mes, messageElement, scrollBehavior = SCROLL_BEHAVIOR.ADJUST) {
        ensureMessageMediaIsArray(mes);

        const chatElement = host.getChatElement();
        const { AudioPlayer, delay, humanFileSize } = host;

        const fileWrapper = messageElement.find('.mes_file_wrapper');
        const mediaWrapper = messageElement.find('.mes_media_wrapper');

        const hasMedia = Array.isArray(mes?.extra?.media) && mes.extra.media.length > 0;
        const hasFiles = Array.isArray(mes?.extra?.files) && mes.extra.files.length > 0;
        const mediaDisplay = hasMedia ? getMediaDisplay(mes) : null;
        const hideMessageText = hasMedia && mes?.extra?.inline_image === false;

        const mediaBlocks = [];
        const mediaPromises = [];

        const chatHeight = (hasMedia || hasFiles) ? chatElement.prop('scrollHeight') : 0;
        const scrollPosition = (hasMedia || hasFiles) ? chatElement.scrollTop() : 0;
        const doAdjustScroll = () => {
            if (!hasMedia && !hasFiles) {
                return;
            }
            if (scrollBehavior === SCROLL_BEHAVIOR.NONE) {
                return;
            }
            if (scrollBehavior === SCROLL_BEHAVIOR.KEEP) {
                chatElement.scrollTop(scrollPosition);
                return;
            }
            const newChatHeight = chatElement.prop('scrollHeight');
            const diff = newChatHeight - chatHeight;
            if (Math.abs(diff) < 1) {
                return;
            }
            chatElement.scrollTop(scrollPosition + diff);
        };

        // Set media display attribute
        messageElement.attr('data-media-display', mediaDisplay);
        // Toggle text visibility
        messageElement.find('.mes_text').toggleClass('inline_media', hideMessageText);

        /**
         * Appends a single image attachment to the message element.
         * @param {object} attachment Image attachment object
         * @param {number} index Index of the image attachment
         * @returns {any} The appended image container element
         */
        function appendImageAttachment(attachment, index) {
            const template = $('#message_image_template .mes_img_container').clone();
            template.attr('data-index', index);

            const image = template.find('.mes_img');
            const imageElement = image.get(0);
            const isImage = imageElement instanceof HTMLImageElement;
            if (isImage) {
                prepareMessageMediaElement(imageElement, {
                    sourceUrl: encodeRelativeMediaUrl(attachment.url),
                    preserveExistingSource: false,
                });
            }
            image.attr('title', attachment.title || mes.extra.title || '');
            mediaPromises.push(new Promise((resolve) => {
                function onLoad() {
                    image.removeAttr('alt');
                    image.removeClass('error');
                    resolve();
                }
                function onError() {
                    image.attr('alt', '');
                    image.addClass('error');
                    resolve();
                }
                if (isImage && imageElement.complete && imageElement.naturalWidth > 0) {
                    onLoad();
                } else {
                    image.off('load').on('load', onLoad);
                    image.off('error').on('error', onError);
                }
            }));

            mediaBlocks.push(template);
            return template;
        }

        /**
         * Appends a single video attachment to the message element.
         * @param {object} attachment Video attachment object
         * @param {number} index Index of the video attachment
         * @returns {any} The appended video container element
         */
        function appendVideoAttachment(attachment, index) {
            const template = $('#message_video_template .mes_video_container').clone();
            template.attr('data-index', index);

            const video = template.find('.mes_video');
            const videoElement = video.get(0);
            const isVideo = videoElement instanceof HTMLVideoElement;
            if (isVideo) {
                prepareMessageMediaElement(videoElement, {
                    sourceUrl: encodeRelativeMediaUrl(attachment.url),
                    preserveExistingSource: false,
                });
            }
            video.attr('title', attachment.title || mes.extra.title || '');
            mediaPromises.push(new Promise((resolve) => {
                function onLoad() {
                    resolve();
                }
                function onError() {
                    video.addClass('error');
                    resolve();
                }
                if (isVideo && videoElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                    onLoad();
                } else {
                    video.off('loadeddata').on('loadeddata', onLoad);
                    video.off('error').on('error', onError);
                }
            }));

            mediaBlocks.push(template);
            return template;
        }

        /**
         * Appends a single audio attachment to the message element.
         * @param {object} attachment Audio attachment object
         * @param {number} index Index of the audio attachment
         * @returns {any} The appended audio container element
         */
        function appendAudioAttachment(attachment, index) {
            const template = $('#message_audio_template .mes_audio_container').clone();
            template.attr('data-index', index);
            const audio = template.find('.mes_audio');
            audio.attr('src', encodeRelativeMediaUrl(attachment.url));
            audio.attr('title', attachment.title || mes.extra.title || '');

            mediaPromises.push(new Promise((resolve) => {
                function onLoad() {
                    resolve();
                }
                function onError() {
                    audio.addClass('error');
                    resolve();
                }
                if (audio.prop('readyState') >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                    onLoad();
                } else {
                    audio.off('loadeddata').on('loadeddata', onLoad);
                    audio.off('error').on('error', onError);
                }
            }));

            new AudioPlayer(audio.get(0), template.get(0));

            mediaBlocks.push(template);
            return template;
        }

        /**
         * Appends a media attachment to the message element.
         * @param {object} attachment Media attachment object
         * @param {number} index Index of the media attachment
         * @returns {any} The appended media container element
         */
        function appendMediaAttachment(attachment, index) {
            if (!attachment.type) {
                attachment.type = MEDIA_TYPE.IMAGE;
            }
            switch (attachment.type) {
                case MEDIA_TYPE.IMAGE:
                    return appendImageAttachment(attachment, index);
                case MEDIA_TYPE.VIDEO:
                    return appendVideoAttachment(attachment, index);
                case MEDIA_TYPE.AUDIO:
                    return appendAudioAttachment(attachment, index);
            }

            console.warn(`Unknown media type: ${attachment.type}, defaulting to image.`, attachment);
            return appendImageAttachment(attachment, index);
        }

        /**
         * Saves the current playback times of media elements in the message.
         * @returns {Map<string, { currentTime: number, paused: boolean }>} Media playback times by source URL
         */
        function saveMediaStates() {
            const states = new Map();
            const media = mediaWrapper.find('video, audio');
            media.each((_, element) => {
                if (element instanceof HTMLMediaElement) {
                    if (!element.currentSrc || element.readyState === HTMLMediaElement.HAVE_NOTHING) {
                        return;
                    }
                    const state = { currentTime: element.currentTime, paused: element.paused };
                    states.set(element.currentSrc, state);
                }
            });
            return states;
        }

        /**
         * Restores the playback times of media elements in the message.
         * @param {Map<string, { currentTime: number, paused: boolean }>} states Media playback times by source URL
         */
        function restoreMediaStates(states) {
            const media = mediaWrapper.find('video, audio');
            media.each((_, element) => {
                if (element instanceof HTMLMediaElement) {
                    const restoreState = () => {
                        if (!states.has(element.currentSrc)) {
                            return;
                        }
                        const state = states.get(element.currentSrc);
                        element.currentTime = state.currentTime;
                        if (!state.paused) {
                            element.play();
                        }
                    };
                    if (element.readyState < HTMLMediaElement.HAVE_METADATA) {
                        element.addEventListener('loadedmetadata', () => restoreState(), { once: true });
                    } else {
                        restoreState();
                    }
                }
            });
        }

        // Add media gallery to message
        if (hasMedia && mediaDisplay === MEDIA_DISPLAY.GALLERY) {
            const mediaIndex = getMediaIndex(mes);
            const selectedMedia = mes.extra.media[mediaIndex];

            const galleryControls = $('#message_gallery_controls .mes_img_swipes').clone();
            const counter = galleryControls.find('.mes_img_swipe_counter');
            counter.text(`${mediaIndex + 1}/${mes.extra.media.length}`);

            const template = appendMediaAttachment(selectedMedia, mediaIndex);
            template.addClass('img_swipes');
            template.append(galleryControls);
        }

        // Add media as a list to message
        if (hasMedia && mediaDisplay === MEDIA_DISPLAY.LIST) {
            for (let index = 0; index < mes.extra.media.length; index++) {
                const attachment = mes.extra.media[index];
                appendMediaAttachment(attachment, index);
            }
        }

        // Remove existing file containers
        fileWrapper.empty();

        // Add files to message
        if (hasFiles) {
            for (let index = 0; index < mes.extra.files.length; index++) {
                const file = mes.extra.files[index];
                const template = $('#message_file_template .mes_file_container').clone();
                template.attr('data-index', index);
                template.find('.mes_file_name').text(file.name).attr('title', file.name);
                template.find('.mes_file_size').text(humanFileSize(file.size)).attr('title', file.size);
                fileWrapper.append(template);
            }
        }

        // Early return if no media
        if (!hasMedia) {
            mediaWrapper.empty();
            ensureMessageMediaMutationObserver();
            enhanceMessageMediaTree(messageElement.get(0));
            doAdjustScroll();
            return;
        }

        // TODO: Consider making this awaitable
        Promise.race([Promise.all(mediaPromises), delay(debounce_timeout.short)]).then(() => {
            const states = saveMediaStates();
            mediaWrapper.empty().append(mediaBlocks);
            ensureMessageMediaMutationObserver();
            enhanceMessageMediaTree(mediaWrapper.get(0), { preserveExistingSource: false });
            enhanceMessageMediaTree(messageElement.get(0));
            restoreMediaStates(states);
            doAdjustScroll();
        });
    }

    /**
     * Highlights code blocks inside a message element and attaches wrap-toggle and copy controls.
     * @param {any} messageElement Message element
     */
    function addCopyToCodeBlocks(messageElement) {
        const codeBlocks = $(messageElement).find('pre code');
        for (let i = 0; i < codeBlocks.length; i++) {
            const codeEl = codeBlocks.get(i);
            const preEl = codeEl?.parentElement;
            if (!codeEl || !preEl) {
                continue;
            }

            if (preEl.querySelectorAll?.('.code-actions').length > 0) {
                continue;
            }

            const rawText = codeEl.textContent ?? '';
            const initialWrapped = codeEl.hasAttribute?.(CODE_WRAP_ATTR)
                ? isCodeBlockWrapped(codeEl)
                : shouldSoftWrapCodeBlock(rawText);
            applyCodeBlockWrapState(codeEl, initialWrapped);

            host.hljs.highlightElement(codeEl);

            const actions = document.createElement('div');
            actions.classList.add('code-actions');
            actions.addEventListener('click', function (e) {
                e.stopPropagation();
            });

            const wrapButton = document.createElement('button');
            wrapButton.setAttribute('type', 'button');
            wrapButton.classList.add('code-action-btn', 'code-wrap-toggle', 'interactable');
            wrapButton.innerHTML = CODE_WRAP_ICON_SVG;

            const syncWrapButton = (wrapped) => {
                const label = wrapped ? t`Disable word wrap` : t`Enable word wrap`;
                wrapButton.setAttribute('aria-pressed', wrapped ? 'true' : 'false');
                wrapButton.classList.toggle('is-active', wrapped);
                wrapButton.title = label;
                wrapButton.setAttribute('aria-label', label);
            };
            syncWrapButton(initialWrapped);

            wrapButton.addEventListener('click', function (e) {
                e.stopPropagation();
                const nextWrapped = !isCodeBlockWrapped(codeEl);
                applyCodeBlockWrapState(codeEl, nextWrapped);
                syncWrapButton(nextWrapped);
            });

            const copyButton = document.createElement('button');
            copyButton.setAttribute('type', 'button');
            copyButton.classList.add('code-action-btn', 'code-copy', 'interactable');
            const copyLabel = t`Copy code`;
            copyButton.title = copyLabel;
            copyButton.setAttribute('aria-label', copyLabel);
            const copyIcon = document.createElement('i');
            copyIcon.classList.add('fa-solid', 'fa-copy');
            copyIcon.setAttribute('aria-hidden', 'true');
            copyButton.appendChild(copyIcon);

            const performCopy = async () => {
                const text = codeEl.textContent;
                await host.copyText(text);
                globalThis.toastr?.info?.(t`Copied!`, '', { timeOut: 2000 });
            };

            copyButton.addEventListener('click', function (e) {
                e.stopPropagation();
                if (e.detail === 0) {
                    void performCopy();
                }
            });
            copyButton.addEventListener('pointerup', async function (e) {
                if (typeof e.button === 'number' && e.button !== 0) {
                    return;
                }
                await performCopy();
            });

            actions.appendChild(wrapButton);
            actions.appendChild(copyButton);
            preEl.classList.add('code-block-with-actions');
            preEl.appendChild(actions);
        }
    }

    return {
        ensureMessageMediaIsArray,
        getMediaDisplay,
        getMediaIndex,
        isMessageMediaLazyLoadEnabled,
        shouldSkipMessageMediaLazyLoad,
        applyMessageMediaHints,
        activateDeferredMessageMedia,
        getMessageMediaObserver,
        getMessageMediaHibernationObserver,
        hibernateOffscreenImage,
        restoreHibernatedImage,
        disconnectObservers,
        deferMessageMediaLoad,
        prepareMessageMediaElement,
        getMessageMediaTargets,
        enhanceMessageMediaTree,
        ensureMessageMediaMutationObserver,
        appendMediaToMessage,
        addCopyToCodeBlocks,
    };
}
