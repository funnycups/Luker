import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { MEDIA_DISPLAY, MEDIA_TYPE, SCROLL_BEHAVIOR } from '../../public/scripts/constants.js';
import {
    MESSAGE_MEDIA_LAZY_ROOT_MARGIN,
    MESSAGE_MEDIA_SELECTOR,
    createMessageMediaPipeline,
    ensureMessageMediaIsArray,
    getMediaIndex,
} from '../../public/scripts/messages/media-pipeline.js';

function matchesSimpleSelector(el, selector) {
    if (!el || typeof selector !== 'string') return false;
    return selector.split(',').some((part) => {
        const tokens = part.trim().split(/\s+/);
        const last = tokens[tokens.length - 1];
        if (!matchesCompoundSelector(el, last)) return false;
        let current = el.parentElement;
        for (let i = tokens.length - 2; i >= 0; i--) {
            let found = false;
            while (current) {
                if (matchesCompoundSelector(current, tokens[i])) {
                    found = true;
                    current = current.parentElement;
                    break;
                }
                current = current.parentElement;
            }
            if (!found) return false;
        }
        return true;
    });
}

function matchesCompoundSelector(el, token) {
    if (!el || !token) return false;
    const attrMatch = token.match(/^\[([^\]=]+)\]$/);
    if (attrMatch) {
        return el.hasAttribute(attrMatch[1]);
    }
    const tagMatch = token.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch && el.tagName !== tagMatch[0].toUpperCase()) {
        return false;
    }
    const classes = [...token.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    return classes.every((cls) => el.classList.contains(cls));
}

function createFakeDomClasses() {
    class FakeElement {
        constructor(tagName = 'div') {
            this.tagName = String(tagName).toUpperCase();
            this.parentElement = null;
            this.children = [];
            this.attrs = new Map();
            this.dataset = {};
            this.title = '';
            this.textContent = '';
            this.isConnected = true;
            this.listeners = new Map();
            this.scrollHeight = 0;
            this.scrollTop = 0;
            const classes = new Set();
            this._classes = classes;
            this.classList = {
                add: (...names) => names.forEach((n) => classes.add(n)),
                remove: (...names) => names.forEach((n) => classes.delete(n)),
                toggle: (name, force) => {
                    const shouldAdd = force === undefined ? !classes.has(name) : Boolean(force);
                    if (shouldAdd) classes.add(name);
                    else classes.delete(name);
                    return shouldAdd;
                },
                contains: (name) => classes.has(name),
            };
        }

        get className() {
            return [...this._classes].join(' ');
        }

        set className(value) {
            this._classes.clear();
            for (const part of String(value || '').split(/\s+/)) {
                if (part) this._classes.add(part);
            }
        }

        setAttribute(name, value) {
            const str = String(value);
            this.attrs.set(name, str);
            if (name === 'class') {
                this.className = str;
            } else if (name === 'title') {
                this.title = str;
            }
        }

        getAttribute(name) {
            return this.attrs.has(name) ? this.attrs.get(name) : null;
        }

        hasAttribute(name) {
            return this.attrs.has(name);
        }

        removeAttribute(name) {
            this.attrs.delete(name);
        }

        appendChild(child) {
            if (child.parentElement) {
                const idx = child.parentElement.children.indexOf(child);
                if (idx >= 0) child.parentElement.children.splice(idx, 1);
            }
            child.parentElement = this;
            this.children.push(child);
            return child;
        }

        matches(selector) {
            return matchesSimpleSelector(this, selector);
        }

        closest(selector) {
            let cur = this;
            while (cur) {
                if (cur.matches(selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }

        querySelectorAll(selector) {
            const out = [];
            const visit = (node) => {
                for (const child of node.children) {
                    if (matchesSimpleSelector(child, selector)) {
                        out.push(child);
                    }
                    visit(child);
                }
            };
            visit(this);
            return out;
        }

        cloneNode(deep = true) {
            const clone = new this.constructor(this.tagName);
            clone.className = this.className;
            clone.title = this.title;
            clone.textContent = this.textContent;
            clone.dataset = { ...this.dataset };
            clone.isConnected = this.isConnected;
            for (const [k, v] of this.attrs.entries()) {
                clone.attrs.set(k, v);
            }
            if (deep) {
                for (const child of this.children) {
                    clone.appendChild(child.cloneNode(true));
                }
            }
            return clone;
        }

        addEventListener(type, handler, options) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push({ handler, once: Boolean(options?.once) });
        }

        removeEventListener(type, handler) {
            const list = this.listeners.get(type);
            if (!list) return;
            const idx = list.findIndex((entry) => entry.handler === handler);
            if (idx >= 0) list.splice(idx, 1);
        }

        dispatchEvent(event) {
            const list = [...(this.listeners.get(event.type) || [])];
            for (const entry of list) {
                if (entry.once) {
                    this.removeEventListener(event.type, entry.handler);
                }
                entry.handler.call(this, event);
            }
        }

        remove() {
            if (!this.parentElement) return;
            const idx = this.parentElement.children.indexOf(this);
            if (idx >= 0) this.parentElement.children.splice(idx, 1);
            this.parentElement = null;
        }
    }

    class FakeDocumentFragment {
        constructor(children = []) {
            this.children = [];
            for (const child of children) {
                this.appendChild(child);
            }
        }

        appendChild(child) {
            this.children.push(child);
            return child;
        }

        querySelectorAll(selector) {
            const out = [];
            const visit = (node) => {
                for (const child of node.children) {
                    if (matchesSimpleSelector(child, selector)) {
                        out.push(child);
                    }
                    visit(child);
                }
            };
            visit(this);
            return out;
        }
    }

    class FakeHTMLImageElement extends FakeElement {
        constructor() {
            super('img');
            this.loading = '';
            this.decoding = '';
            this.complete = false;
            this.naturalWidth = 0;
            this.currentSrc = '';
        }
    }

    class FakeHTMLMediaElement extends FakeElement {
        constructor(tagName = 'media') {
            super(tagName);
            this.preload = '';
            this.readyState = 0;
            this.currentSrc = '';
            this.currentTime = 0;
            this.paused = true;
            this.load = jest.fn();
            this.play = jest.fn(() => {
                this.paused = false;
            });
        }
    }
    FakeHTMLMediaElement.HAVE_NOTHING = 0;
    FakeHTMLMediaElement.HAVE_METADATA = 1;
    FakeHTMLMediaElement.HAVE_CURRENT_DATA = 2;

    class FakeHTMLVideoElement extends FakeHTMLMediaElement {
        constructor() {
            super('video');
        }
    }

    class FakeHTMLAudioElement extends FakeHTMLMediaElement {
        constructor() {
            super('audio');
        }
    }

    return {
        FakeElement,
        FakeDocumentFragment,
        FakeHTMLImageElement,
        FakeHTMLMediaElement,
        FakeHTMLVideoElement,
        FakeHTMLAudioElement,
    };
}

function createFakeJQuery(templates = {}) {
    function wrap(input) {
        const items = Array.isArray(input) ? input.filter(Boolean) : (input ? [input] : []);
        const api = {
            length: items.length,
            get(index) {
                return index === undefined ? items.slice() : items[index];
            },
            each(fn) {
                items.forEach((el, idx) => fn.call(el, idx, el));
                return api;
            },
            find(selector) {
                const found = [];
                for (const el of items) {
                    if (typeof el.querySelectorAll === 'function') {
                        found.push(...el.querySelectorAll(selector));
                    }
                }
                return wrap(found);
            },
            clone() {
                return wrap(items.map((el) => el.cloneNode(true)));
            },
            attr(name, value) {
                if (value === undefined) return items[0]?.getAttribute(name) ?? undefined;
                for (const el of items) {
                    if (value === null || value === undefined) {
                        el.removeAttribute(name);
                    } else {
                        el.setAttribute(name, value);
                    }
                }
                return api;
            },
            removeAttr(name) {
                for (const el of items) el.removeAttribute(name);
                return api;
            },
            prop(name, value) {
                if (value === undefined) return items[0]?.[name];
                for (const el of items) el[name] = value;
                return api;
            },
            scrollTop(value) {
                if (value === undefined) return items[0]?.scrollTop ?? 0;
                for (const el of items) el.scrollTop = value;
                return api;
            },
            text(value) {
                if (value === undefined) return items[0]?.textContent ?? '';
                for (const el of items) el.textContent = String(value);
                return api;
            },
            addClass(cls) {
                for (const el of items) {
                    for (const c of String(cls).split(/\s+/)) {
                        if (c) el.classList.add(c);
                    }
                }
                return api;
            },
            removeClass(cls) {
                for (const el of items) {
                    for (const c of String(cls).split(/\s+/)) {
                        if (c) el.classList.remove(c);
                    }
                }
                return api;
            },
            toggleClass(cls, force) {
                for (const el of items) el.classList.toggle(cls, force);
                return api;
            },
            empty() {
                for (const el of items) {
                    for (const child of el.children) child.parentElement = null;
                    el.children.length = 0;
                }
                return api;
            },
            append(...args) {
                for (const el of items) {
                    for (const arg of args) {
                        if (Array.isArray(arg)) {
                            for (const item of arg) {
                                const nodes = typeof item?.get === 'function' ? item.get() : [item];
                                for (const node of nodes) {
                                    if (node) el.appendChild(node);
                                }
                            }
                        } else {
                            const nodes = typeof arg?.get === 'function' ? arg.get() : [arg];
                            for (const node of nodes) {
                                if (node) el.appendChild(node);
                            }
                        }
                    }
                }
                return api;
            },
            off(eventName) {
                for (const el of items) el.listeners?.delete(eventName);
                return api;
            },
            on(eventName, handler) {
                for (const el of items) el.addEventListener(eventName, handler);
                return api;
            },
        };
        return api;
    }

    return function fakeJQuery(selectorOrNode) {
        if (typeof selectorOrNode === 'string') {
            return wrap(templates[selectorOrNode] ? [templates[selectorOrNode]] : []);
        }
        if (selectorOrNode && typeof selectorOrNode.get === 'function') {
            return selectorOrNode;
        }
        return wrap(selectorOrNode);
    };
}

const originalGlobals = new Map();

function setGlobal(name, value) {
    if (!originalGlobals.has(name)) {
        originalGlobals.set(name, {
            existed: Object.hasOwn(globalThis, name),
            value: globalThis[name],
        });
    }
    if (value === undefined) {
        delete globalThis[name];
    } else {
        globalThis[name] = value;
    }
}

function restoreGlobals() {
    for (const [name, entry] of originalGlobals.entries()) {
        if (entry.existed) {
            globalThis[name] = entry.value;
        } else {
            delete globalThis[name];
        }
    }
    originalGlobals.clear();
}

function installDomGlobals() {
    const dom = createFakeDomClasses();
    setGlobal('Element', dom.FakeElement);
    setGlobal('DocumentFragment', dom.FakeDocumentFragment);
    setGlobal('HTMLImageElement', dom.FakeHTMLImageElement);
    setGlobal('HTMLMediaElement', dom.FakeHTMLMediaElement);
    setGlobal('HTMLVideoElement', dom.FakeHTMLVideoElement);
    setGlobal('HTMLAudioElement', dom.FakeHTMLAudioElement);
    setGlobal('document', {
        createElement: (tag) => {
            if (tag === 'img') return new dom.FakeHTMLImageElement();
            if (tag === 'video') return new dom.FakeHTMLVideoElement();
            if (tag === 'audio') return new dom.FakeHTMLAudioElement();
            return new dom.FakeElement(tag);
        },
    });
    return dom;
}

function createTemplateMap(dom) {
    const imgContainer = new dom.FakeElement('div');
    imgContainer.classList.add('mes_img_container');
    const imgEl = new dom.FakeHTMLImageElement();
    imgEl.classList.add('mes_img');
    imgContainer.appendChild(imgEl);

    const videoContainer = new dom.FakeElement('div');
    videoContainer.classList.add('mes_video_container');
    const videoEl = new dom.FakeHTMLVideoElement();
    videoEl.classList.add('mes_video');
    videoContainer.appendChild(videoEl);

    const audioContainer = new dom.FakeElement('div');
    audioContainer.classList.add('mes_audio_container');
    const audioEl = new dom.FakeHTMLAudioElement();
    audioEl.classList.add('mes_audio');
    audioContainer.appendChild(audioEl);

    const galleryControls = new dom.FakeElement('div');
    galleryControls.classList.add('mes_img_swipes');
    const counter = new dom.FakeElement('span');
    counter.classList.add('mes_img_swipe_counter');
    galleryControls.appendChild(counter);

    const fileContainer = new dom.FakeElement('div');
    fileContainer.classList.add('mes_file_container');
    const fileName = new dom.FakeElement('span');
    fileName.classList.add('mes_file_name');
    const fileSize = new dom.FakeElement('span');
    fileSize.classList.add('mes_file_size');
    fileContainer.appendChild(fileName);
    fileContainer.appendChild(fileSize);

    return {
        '#message_image_template .mes_img_container': imgContainer,
        '#message_video_template .mes_video_container': videoContainer,
        '#message_audio_template .mes_audio_container': audioContainer,
        '#message_gallery_controls .mes_img_swipes': galleryControls,
        '#message_file_template .mes_file_container': fileContainer,
    };
}

function createMessageElement(dom) {
    const mes = new dom.FakeElement('div');
    mes.classList.add('mes');
    const mesText = new dom.FakeElement('div');
    mesText.classList.add('mes_text');
    const mediaWrapper = new dom.FakeElement('div');
    mediaWrapper.classList.add('mes_media_wrapper');
    const fileWrapper = new dom.FakeElement('div');
    fileWrapper.classList.add('mes_file_wrapper');
    mes.appendChild(mesText);
    mes.appendChild(mediaWrapper);
    mes.appendChild(fileWrapper);
    return { mes, mesText, mediaWrapper, fileWrapper };
}

afterEach(() => {
    restoreGlobals();
    jest.restoreAllMocks();
});

describe('message media pipeline', () => {
    test('exports selector and lazy root margin constants verbatim', () => {
        expect(MESSAGE_MEDIA_SELECTOR).toBe('.mes_text img, .mes_text video, .mes_media_wrapper img, .mes_media_wrapper video');
        expect(MESSAGE_MEDIA_LAZY_ROOT_MARGIN).toBe('200px 0px');
    });

    test('ensureMessageMediaIsArray migrates legacy file, image_swipes, image, and video properties and is idempotent', () => {
        const traceSpy = jest.spyOn(console, 'trace').mockImplementation(() => {});

        expect(() => ensureMessageMediaIsArray(null)).not.toThrow();
        expect(() => ensureMessageMediaIsArray({})).not.toThrow();

        const mes = {
            extra: {
                file: { name: 'notes.txt', size: 12 },
                image_swipes: ['/img/a.png', '/img/b.png'],
                image: '/img/b.png',
                video: '/vid/clip.mp4',
            },
        };

        ensureMessageMediaIsArray(mes);

        expect(mes.extra.files).toEqual([{ name: 'notes.txt', size: 12 }]);
        expect(mes.extra.media_display).toBe(MEDIA_DISPLAY.GALLERY);
        expect(mes.extra.media_index).toBe(1);
        expect(mes.extra.media).toEqual([
            { type: MEDIA_TYPE.IMAGE, url: '/img/a.png' },
            { type: MEDIA_TYPE.IMAGE, url: '/img/b.png' },
            { type: MEDIA_TYPE.VIDEO, url: '/vid/clip.mp4' },
        ]);

        // Legacy single properties become non-enumerable, non-configurable getter/setter wrappers.
        for (const prop of ['file', 'image', 'video']) {
            const desc = Object.getOwnPropertyDescriptor(mes.extra, prop);
            expect(desc.enumerable).toBe(false);
            expect(desc.configurable).toBe(false);
            expect(typeof desc.get).toBe('function');
            expect(typeof desc.set).toBe('function');
        }

        expect(mes.extra.file).toEqual({ name: 'notes.txt', size: 12 });
        expect(mes.extra.image).toBe('/img/a.png');
        expect(mes.extra.video).toBe('/vid/clip.mp4');
        mes.extra.image = '/img/ignored.png';
        expect(mes.extra.image).toBe('/img/a.png');
        expect(traceSpy).toHaveBeenCalled();

        // Calling a second time must be idempotent without throwing or duplicating items.
        ensureMessageMediaIsArray(mes);
        expect(mes.extra.files).toHaveLength(1);
        expect(mes.extra.media).toHaveLength(3);
        expect(mes.extra.media_index).toBe(1);
    });

    test('getMediaDisplay honors message override and power_user fallback, and getMediaIndex clamps invalid values', () => {
        const powerUser = { media_display: MEDIA_DISPLAY.GALLERY, message_media_lazy_load: true };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: jest.fn(),
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => powerUser,
            getChatElement: () => ({ get: () => null }),
        });

        expect(pipeline.getMediaDisplay({ extra: { media_display: MEDIA_DISPLAY.LIST } })).toBe(MEDIA_DISPLAY.LIST);
        expect(pipeline.getMediaDisplay({ extra: {} })).toBe(MEDIA_DISPLAY.GALLERY);
        expect(pipeline.getMediaDisplay({ extra: { media_display: 'invalid' } })).toBe(MEDIA_DISPLAY.LIST);
        powerUser.media_display = undefined;
        expect(pipeline.getMediaDisplay({ extra: {} })).toBe(MEDIA_DISPLAY.LIST);

        expect(getMediaIndex({ extra: {} })).toBe(0);
        expect(getMediaIndex({ extra: { media: [1, 2], media_index: -1 } })).toBe(0);
        expect(getMediaIndex({ extra: { media: [1, 2], media_index: 2 } })).toBe(0);
        expect(getMediaIndex({ extra: { media: [1, 2], media_index: NaN } })).toBe(0);
        expect(getMediaIndex({ extra: { media: [1, 2], media_index: 1 } })).toBe(1);
        expect(pipeline.getMediaIndex({ extra: { media: [1, 2, 3], media_index: 2 } })).toBe(2);
    });

    test('lazy-loading pipeline defers, observes, activates, honors data-no-lazy-media, and resets observers', () => {
        const dom = installDomGlobals();
        const ioInstances = [];
        class FakeIntersectionObserver {
            constructor(callback, options) {
                this.callback = callback;
                this.options = options;
                this.observed = [];
                this.unobserved = [];
                this.disconnected = false;
                ioInstances.push(this);
            }

            observe(target) {
                this.observed.push(target);
            }

            unobserve(target) {
                this.unobserved.push(target);
            }

            disconnect() {
                this.disconnected = true;
            }
        }
        setGlobal('IntersectionObserver', FakeIntersectionObserver);

        const moInstances = [];
        class FakeMutationObserver {
            constructor(callback) {
                this.callback = callback;
                this.observed = null;
                this.disconnected = false;
                moInstances.push(this);
            }

            observe(root, options) {
                this.observed = { root, options };
            }

            disconnect() {
                this.disconnected = true;
            }
        }
        setGlobal('MutationObserver', FakeMutationObserver);

        const chatRoot = new dom.FakeElement('div');
        const powerUser = { media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: true };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: jest.fn(),
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => powerUser,
            getChatElement: () => ({ get: () => chatRoot }),
        });

        expect(pipeline.isMessageMediaLazyLoadEnabled()).toBe(true);
        powerUser.message_media_lazy_load = false;
        expect(pipeline.isMessageMediaLazyLoadEnabled()).toBe(false);
        powerUser.message_media_lazy_load = true;

        // Image hints and deferred loading lifecycle.
        const img = new dom.FakeHTMLImageElement();
        pipeline.prepareMessageMediaElement(img, { sourceUrl: '/img/lazy.png', preserveExistingSource: false });
        expect(img.loading).toBe('lazy');
        expect(img.decoding).toBe('async');
        expect(img.getAttribute('fetchpriority')).toBe('low');
        expect(img.getAttribute('src')).toBeNull();
        expect(img.dataset.lazyMediaSource).toBe('/img/lazy.png');
        expect(ioInstances).toHaveLength(1);
        expect(ioInstances[0].options).toEqual({
            root: chatRoot,
            rootMargin: MESSAGE_MEDIA_LAZY_ROOT_MARGIN,
            threshold: 0.01,
        });
        expect(ioInstances[0].observed).toEqual([img]);

        // Intersection callback activates deferred image and unobserves it.
        ioInstances[0].callback([{ isIntersecting: true, target: img }]);
        expect(img.getAttribute('src')).toBe('/img/lazy.png');
        expect(img.dataset.lazyMediaActive).toBe('true');
        expect(img.dataset.lazyMediaSource).toBeUndefined();
        expect(ioInstances[0].unobserved).toEqual([img]);

        // Video hints and deferred loading lifecycle.
        const video = new dom.FakeHTMLVideoElement();
        pipeline.prepareMessageMediaElement(video, { sourceUrl: '/vid/lazy.mp4', preserveExistingSource: false });
        expect(video.preload).toBe('none');
        expect(video.dataset.lazyMediaPreload).toBe('metadata');
        expect(video.getAttribute('src')).toBeNull();
        expect(video.load).toHaveBeenCalledTimes(1);

        pipeline.activateDeferredMessageMedia(video);
        expect(video.preload).toBe('metadata');
        expect(video.getAttribute('src')).toBe('/vid/lazy.mp4');
        expect(video.load).toHaveBeenCalledTimes(2);
        expect(video.dataset.lazyMediaActive).toBe('true');
        expect(video.dataset.lazyMediaPreload).toBeUndefined();

        // Opt-out via [data-no-lazy-media] skips deferral and keeps eager loading.
        const optOutContainer = new dom.FakeElement('div');
        optOutContainer.setAttribute('data-no-lazy-media', '');
        const eagerImg = new dom.FakeHTMLImageElement();
        const eagerVideo = new dom.FakeHTMLVideoElement();
        optOutContainer.appendChild(eagerImg);
        optOutContainer.appendChild(eagerVideo);
        expect(pipeline.shouldSkipMessageMediaLazyLoad(eagerImg)).toBe(true);
        expect(pipeline.shouldSkipMessageMediaLazyLoad(img)).toBe(false);

        pipeline.applyMessageMediaHints(eagerImg);
        expect(eagerImg.loading).toBe('');
        pipeline.prepareMessageMediaElement(eagerImg, { sourceUrl: '/img/eager.png' });
        expect(eagerImg.getAttribute('src')).toBe('/img/eager.png');
        expect(eagerImg.dataset.lazyMediaSource).toBeUndefined();

        pipeline.applyMessageMediaHints(eagerVideo);
        expect(eagerVideo.preload).toBe('metadata');

        // Existing source is preserved when preserveExistingSource=true.
        const existingImg = new dom.FakeHTMLImageElement();
        existingImg.setAttribute('src', '/img/existing.png');
        pipeline.prepareMessageMediaElement(existingImg, { preserveExistingSource: true });
        expect(existingImg.getAttribute('src')).toBe('/img/existing.png');
        expect(existingImg.dataset.lazyMediaSource).toBeUndefined();

        // Tree discovery and mutation observer.
        const { mes, mesText, mediaWrapper } = createMessageElement(dom);
        const textImg = new dom.FakeHTMLImageElement();
        const wrapperVid = new dom.FakeHTMLVideoElement();
        textImg.setAttribute('src', '/img/in-text.png');
        wrapperVid.setAttribute('src', '/vid/in-wrap.mp4');
        mesText.appendChild(textImg);
        mediaWrapper.appendChild(wrapperVid);
        const fragment = new dom.FakeDocumentFragment([mes]);
        expect(pipeline.getMessageMediaTargets(fragment)).toEqual([textImg, wrapperVid]);
        expect(pipeline.getMessageMediaTargets(textImg)).toEqual([textImg]);
        expect(pipeline.getMessageMediaTargets(null)).toEqual([]);

        pipeline.ensureMessageMediaMutationObserver();
        expect(moInstances).toHaveLength(1);
        expect(moInstances[0].observed).toEqual({
            root: chatRoot,
            options: { childList: true, subtree: true },
        });
        const addedImg = new dom.FakeHTMLImageElement();
        addedImg.setAttribute('src', '/img/added.png');
        const addedText = new dom.FakeElement('div');
        addedText.classList.add('mes_text');
        addedText.appendChild(addedImg);
        moInstances[0].callback([{ addedNodes: [addedText] }]);
        expect(addedImg.loading).toBe('lazy');
        expect(addedImg.getAttribute('src')).toBe('/img/added.png');

        // resetObservers disconnects both observers and clears cached instances.
        pipeline.resetObservers();
        expect(ioInstances[0].disconnected).toBe(true);
        expect(moInstances[0].disconnected).toBe(true);
        expect(pipeline.getMessageMediaObserver()).toBe(ioInstances[1]);
        expect(ioInstances).toHaveLength(2);
    });

    test('appendMediaToMessage renders list and gallery attachments, files, data/blob URLs, and adjusts scroll', async () => {
        const dom = installDomGlobals();
        const templates = createTemplateMap(dom);
        const fakeJQuery = createFakeJQuery(templates);
        setGlobal('$', fakeJQuery);

        const chatRoot = new dom.FakeElement('div');
        chatRoot.scrollHeight = 1000;
        chatRoot.scrollTop = 200;
        const chatElement = fakeJQuery(chatRoot);

        const audioPlayerInstances = [];
        class FakeAudioPlayer {
            constructor(audioEl, containerEl) {
                audioPlayerInstances.push({ audioEl, containerEl });
            }
        }

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const powerUser = { media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: false };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: FakeAudioPlayer,
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (bytes) => `${bytes} bytes`,
            getPowerUser: () => powerUser,
            getChatElement: () => chatElement,
        });

        // List mode with image (relative URL encoded), data URL, video, audio, unknown type, and files.
        const { mes, mesText, mediaWrapper, fileWrapper } = createMessageElement(dom);
        const mesElement = fakeJQuery(mes);
        const message = {
            extra: {
                title: 'Fallback title',
                inline_image: false,
                media: [
                    { type: MEDIA_TYPE.IMAGE, url: 'user/images/my pic.png', title: 'Pic' },
                    { type: MEDIA_TYPE.IMAGE, url: 'data:image/png;base64,AA==' },
                    { type: MEDIA_TYPE.VIDEO, url: 'blob:https://example.test/1234' },
                    { type: MEDIA_TYPE.AUDIO, url: 'user/audio/track #1.mp3' },
                    { type: 'unknown', url: 'user/images/fallback.png' },
                ],
                files: [{ name: 'report.txt', size: 42 }],
            },
        };

        pipeline.appendMediaToMessage(message, mesElement, SCROLL_BEHAVIOR.ADJUST);
        // Simulate content growth before the Promise.race resolves.
        chatRoot.scrollHeight = 1150;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(mes.getAttribute('data-media-display')).toBe(MEDIA_DISPLAY.LIST);
        expect(mesText.classList.contains('inline_media')).toBe(true);
        expect(fileWrapper.children).toHaveLength(1);
        expect(fileWrapper.children[0].querySelectorAll('.mes_file_name')[0].textContent).toBe('report.txt');
        expect(fileWrapper.children[0].querySelectorAll('.mes_file_size')[0].textContent).toBe('42 bytes');
        expect(mediaWrapper.children).toHaveLength(5);

        const img0 = mediaWrapper.children[0].querySelectorAll('.mes_img')[0];
        const img1 = mediaWrapper.children[1].querySelectorAll('.mes_img')[0];
        const vid2 = mediaWrapper.children[2].querySelectorAll('.mes_video')[0];
        const aud3 = mediaWrapper.children[3].querySelectorAll('.mes_audio')[0];
        const img4 = mediaWrapper.children[4].querySelectorAll('.mes_img')[0];

        expect(img0.getAttribute('src')).toBe('user/images/my%20pic.png');
        expect(img0.title).toBe('Pic');
        expect(img1.getAttribute('src')).toBe('data:image/png;base64,AA==');
        expect(img1.title).toBe('Fallback title');
        expect(vid2.getAttribute('src')).toBe('blob:https://example.test/1234');
        expect(aud3.getAttribute('src')).toBe('user/audio/track%20%231.mp3');
        expect(audioPlayerInstances).toHaveLength(1);
        expect(img4.getAttribute('src')).toBe('user/images/fallback.png');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown media type: unknown'), expect.any(Object));
        expect(chatRoot.scrollTop).toBe(350);

        // Gallery mode renders only selected media item with counter controls.
        const galleryMsgEl = createMessageElement(dom);
        chatRoot.scrollHeight = 1000;
        chatRoot.scrollTop = 100;
        pipeline.appendMediaToMessage({
            extra: {
                media_display: MEDIA_DISPLAY.GALLERY,
                media_index: 1,
                media: [
                    { type: MEDIA_TYPE.IMAGE, url: '/a.png' },
                    { type: MEDIA_TYPE.IMAGE, url: '/b.png' },
                ],
            },
        }, fakeJQuery(galleryMsgEl.mes), SCROLL_BEHAVIOR.KEEP);
        chatRoot.scrollHeight = 1200;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(galleryMsgEl.mes.getAttribute('data-media-display')).toBe(MEDIA_DISPLAY.GALLERY);
        expect(galleryMsgEl.mediaWrapper.children).toHaveLength(1);
        const container = galleryMsgEl.mediaWrapper.children[0];
        expect(container.classList.contains('img_swipes')).toBe(true);
        expect(container.getAttribute('data-index')).toBe('1');
        expect(container.querySelectorAll('.mes_img_swipe_counter')[0].textContent).toBe('2/2');
        expect(chatRoot.scrollTop).toBe(100);

        // Empty media path clears wrapper and respects SCROLL_BEHAVIOR.NONE.
        chatRoot.scrollTop = 75;
        pipeline.appendMediaToMessage({ extra: { media: [] } }, fakeJQuery(galleryMsgEl.mes), SCROLL_BEHAVIOR.NONE);
        expect(galleryMsgEl.mediaWrapper.children).toHaveLength(0);
        expect(chatRoot.scrollTop).toBe(75);
    });

    test('addCopyToCodeBlocks highlights code, copies text, and resolves toastr dynamically per call', async () => {
        const dom = installDomGlobals();
        const fakeJQuery = createFakeJQuery();
        setGlobal('$', fakeJQuery);

        const initialToastr = { info: jest.fn() };
        const replacedToastr = { info: jest.fn() };
        setGlobal('toastr', initialToastr);

        const hljs = { highlightElement: jest.fn() };
        const copyText = jest.fn(async () => {});
        const pipeline = createMessageMediaPipeline({
            hljs,
            AudioPlayer: jest.fn(),
            copyText,
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => ({ media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: true }),
            getChatElement: () => fakeJQuery([]),
        });

        const { mes, mesText } = createMessageElement(dom);
        const pre = new dom.FakeElement('pre');
        const code = new dom.FakeElement('code');
        code.textContent = 'console.log(42);';
        pre.appendChild(code);
        mesText.appendChild(pre);

        pipeline.addCopyToCodeBlocks(fakeJQuery(mes));

        expect(hljs.highlightElement).toHaveBeenCalledWith(code);
        expect(code.children).toHaveLength(1);
        const copyBtn = code.children[0];
        expect(copyBtn.tagName).toBe('I');
        expect(copyBtn.classList.contains('fa-solid')).toBe(true);
        expect(copyBtn.classList.contains('fa-copy')).toBe(true);
        expect(copyBtn.classList.contains('code-copy')).toBe(true);
        expect(copyBtn.classList.contains('interactable')).toBe(true);
        expect(copyBtn.title).toBe('Copy code');

        const clickEvent = { type: 'click', stopPropagation: jest.fn() };
        copyBtn.dispatchEvent(clickEvent);
        expect(clickEvent.stopPropagation).toHaveBeenCalledTimes(1);

        // Swap globalThis.toastr AFTER pipeline creation and button wiring.
        setGlobal('toastr', replacedToastr);
        copyBtn.dispatchEvent({ type: 'pointerup' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(copyText).toHaveBeenCalledWith('console.log(42);');
        expect(initialToastr.info).not.toHaveBeenCalled();
        expect(replacedToastr.info).toHaveBeenCalledWith('Copied!', '', { timeOut: 2000 });
    });
});
