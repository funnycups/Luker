import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { MEDIA_DISPLAY, MEDIA_TYPE, SCROLL_BEHAVIOR, debounce_timeout } from '../../public/scripts/constants.js';
import { eventSource, event_types } from '../../public/scripts/events.js';
import {
    MESSAGE_MEDIA_LAZY_ROOT_MARGIN,
    MESSAGE_MEDIA_SELECTOR,
    createMessageMediaPipeline,
    ensureMessageMediaIsArray,
    getMediaIndex,
} from '../../public/scripts/messages/media-pipeline.js';
import {
    createMessageRenderer,
    formatCharacterAvatar,
} from '../../public/scripts/messages/renderer.js';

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
    let remaining = token;
    const attrMatches = [...remaining.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    remaining = remaining.replace(/\[[^\]]+\]/g, '');
    const idMatch = remaining.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch && el.getAttribute('id') !== idMatch[1]) {
        return false;
    }
    remaining = remaining.replace(/#[a-zA-Z0-9_-]+/g, '');
    const classes = [...remaining.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
    remaining = remaining.replace(/\.[a-zA-Z0-9_-]+/g, '');
    const tagMatch = remaining.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch && el.tagName !== tagMatch[0].toUpperCase()) {
        return false;
    }
    for (const [, name, expected] of attrMatches) {
        if (expected === undefined) {
            if (!el.hasAttribute(name)) return false;
        } else if (el.getAttribute(name) !== expected) {
            return false;
        }
    }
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
            this.clientHeight = 0;
            this.scrollTop = 0;
            this.innerHTML = '';
            this.style = {};
            this._rect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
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

        getBoundingClientRect() {
            return this._rect;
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
    function wrap(input, prevItems = []) {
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
                return wrap(found, items);
            },
            clone() {
                return wrap(items.map((el) => el.cloneNode(true)));
            },
            attr(name, value) {
                if (name && typeof name === 'object') {
                    for (const [key, val] of Object.entries(name)) {
                        api.attr(key, val);
                    }
                    return api;
                }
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
                const nodes = normalizeNodes(args);
                for (const el of items) {
                    for (const node of nodes) {
                        if (node.parentElement) node.remove();
                        node.parentElement = el;
                        el.children.push(node);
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
            toArray() {
                return items.slice();
            },
            children(selector) {
                const out = [];
                for (const el of items) {
                    for (const child of el.children) {
                        if (!selector || matchesSimpleSelector(child, selector)) {
                            out.push(child);
                        }
                    }
                }
                return wrap(out);
            },
            first() {
                return wrap(items.length > 0 ? [items[0]] : []);
            },
            last() {
                return wrap(items.length > 0 ? [items[items.length - 1]] : []);
            },
            slice(start, end) {
                return wrap(items.slice(start, end));
            },
            filter(selector) {
                return wrap(items.filter((el) => matchesSimpleSelector(el, selector)));
            },
            nextAll(selector) {
                const out = [];
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx < 0) continue;
                    for (let i = idx + 1; i < el.parentElement.children.length; i++) {
                        const sib = el.parentElement.children[i];
                        if (!selector || matchesSimpleSelector(sib, selector)) {
                            out.push(sib);
                        }
                    }
                }
                return wrap([...new Set(out)]);
            },
            addBack() {
                return wrap([...new Set([...prevItems, ...items])]);
            },
            prepend(...args) {
                for (const el of items) {
                    const nodes = normalizeNodes(args);
                    for (let i = nodes.length - 1; i >= 0; i--) {
                        const node = nodes[i];
                        if (node.parentElement) node.remove();
                        node.parentElement = el;
                        el.children.unshift(node);
                    }
                }
                return api;
            },
            after(...args) {
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const nodes = normalizeNodes(args);
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx < 0) continue;
                    for (let i = 0; i < nodes.length; i++) {
                        const node = nodes[i];
                        if (node.parentElement) node.remove();
                        node.parentElement = el.parentElement;
                        el.parentElement.children.splice(idx + 1 + i, 0, node);
                    }
                }
                return api;
            },
            before(...args) {
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const nodes = normalizeNodes(args);
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx < 0) continue;
                    for (let i = 0; i < nodes.length; i++) {
                        const node = nodes[i];
                        if (node.parentElement) node.remove();
                        node.parentElement = el.parentElement;
                        el.parentElement.children.splice(idx + i, 0, node);
                    }
                }
                return api;
            },
            insertAfter(target) {
                wrap(target).after(items);
                return api;
            },
            insertBefore(target) {
                wrap(target).before(items);
                return api;
            },
            prev(selector) {
                const out = [];
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx > 0) {
                        const sib = el.parentElement.children[idx - 1];
                        if (!selector || matchesSimpleSelector(sib, selector)) out.push(sib);
                    }
                }
                return wrap(out);
            },
            next(selector) {
                const out = [];
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx >= 0 && idx + 1 < el.parentElement.children.length) {
                        const sib = el.parentElement.children[idx + 1];
                        if (!selector || matchesSimpleSelector(sib, selector)) out.push(sib);
                    }
                }
                return wrap(out);
            },
            replaceWith(node) {
                for (const el of items) {
                    if (!el.parentElement) continue;
                    const idx = el.parentElement.children.indexOf(el);
                    if (idx >= 0) {
                        const next = typeof node?.get === 'function' ? node.get(0) : node;
                        if (next.parentElement) next.remove();
                        next.parentElement = el.parentElement;
                        el.parentElement.children[idx] = next;
                        el.parentElement = null;
                    }
                }
                return api;
            },
            remove() {
                for (const el of items) el.remove();
                return api;
            },
            html(value) {
                if (value === undefined) return items[0]?.innerHTML ?? '';
                for (const el of items) {
                    el.innerHTML = String(value);
                    el.textContent = String(value);
                }
                return api;
            },
            show() {
                for (const el of items) el.style.display = '';
                return api;
            },
            hide() {
                for (const el of items) el.style.display = 'none';
                return api;
            },
            parent() {
                return wrap(items.map((el) => el.parentElement).filter(Boolean));
            },
        };
        api[0] = items[0];
        return api;
    }

    function normalizeNodes(args) {
        const nodes = [];
        for (const arg of args) {
            if (typeof arg === 'string') {
                const idMatch = arg.match(/id="([^"]+)"/);
                const el = templates.__createElement ? templates.__createElement('div') : null;
                if (el) {
                    if (idMatch) el.setAttribute('id', idMatch[1]);
                    el.innerHTML = arg;
                    el.textContent = arg;
                    nodes.push(el);
                }
            } else if (Array.isArray(arg)) {
                nodes.push(...normalizeNodes(arg));
            } else if (arg && typeof arg.get === 'function') {
                nodes.push(...arg.get());
            } else if (arg) {
                nodes.push(arg);
            }
        }
        return nodes;
    }

    return function fakeJQuery(selectorOrNode) {
        if (typeof selectorOrNode === 'string') {
            if (templates[selectorOrNode]) return wrap([templates[selectorOrNode]]);
            if (templates.__root && selectorOrNode.startsWith('#')) {
                return wrap(templates.__root.querySelectorAll(selectorOrNode));
            }
            return wrap([]);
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

    test('addCopyToCodeBlocks highlights code, wires wrap toggle and copy actions in pre, and resolves toastr dynamically per call', async () => {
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
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(code.children).toHaveLength(0);
        expect(pre.classList.contains('code-block-with-actions')).toBe(true);

        const actions = pre.children.find((child) => child.classList.contains('code-actions'));
        expect(actions).toBeDefined();
        expect(actions.children).toHaveLength(2);

        const [wrapBtn, copyBtn] = actions.children;
        expect(wrapBtn.tagName).toBe('BUTTON');
        expect(wrapBtn.classList.contains('code-wrap-toggle')).toBe(true);
        expect(wrapBtn.classList.contains('code-action-btn')).toBe(true);
        expect(wrapBtn.classList.contains('interactable')).toBe(true);
        expect(wrapBtn.classList.contains('is-active')).toBe(true);
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.title).toBe('Disable word wrap');

        // Clicking wrap toggle flips soft wrapping off and back on without bubbling
        const wrapClickOff = { type: 'click', stopPropagation: jest.fn() };
        wrapBtn.dispatchEvent(wrapClickOff);
        expect(wrapClickOff.stopPropagation).toHaveBeenCalledTimes(1);
        expect(code.getAttribute('data-code-wrap')).toBe('off');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
        expect(wrapBtn.classList.contains('is-active')).toBe(false);
        expect(wrapBtn.title).toBe('Enable word wrap');

        const wrapClickOn = { type: 'click', stopPropagation: jest.fn() };
        wrapBtn.dispatchEvent(wrapClickOn);
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.classList.contains('is-active')).toBe(true);

        expect(copyBtn.tagName).toBe('BUTTON');
        expect(copyBtn.classList.contains('code-copy')).toBe(true);
        expect(copyBtn.classList.contains('code-action-btn')).toBe(true);
        expect(copyBtn.classList.contains('interactable')).toBe(true);
        expect(copyBtn.title).toBe('Copy code');

        const clickEvent = { type: 'click', detail: 1, stopPropagation: jest.fn() };
        copyBtn.dispatchEvent(clickEvent);
        expect(clickEvent.stopPropagation).toHaveBeenCalledTimes(1);

        // Swap globalThis.toastr AFTER pipeline creation and button wiring.
        setGlobal('toastr', replacedToastr);
        copyBtn.dispatchEvent({ type: 'pointerup' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(copyText).toHaveBeenCalledWith('console.log(42);');
        expect(initialToastr.info).not.toHaveBeenCalled();
        expect(replacedToastr.info).toHaveBeenCalledWith('Copied!', '', { timeOut: 2000 });

        // Calling addCopyToCodeBlocks again on the same element is idempotent.
        pipeline.addCopyToCodeBlocks(fakeJQuery(mes));
        expect(pre.children.filter((child) => child.classList.contains('code-actions'))).toHaveLength(1);
    });

    test('addCopyToCodeBlocks defaults very long single-line code blocks to unwrapped while allowing manual toggle', () => {
        const dom = installDomGlobals();
        const fakeJQuery = createFakeJQuery();
        setGlobal('$', fakeJQuery);

        const hljs = { highlightElement: jest.fn() };
        const pipeline = createMessageMediaPipeline({
            hljs,
            AudioPlayer: jest.fn(),
            copyText: jest.fn(async () => {}),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => ({ media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: true }),
            getChatElement: () => fakeJQuery([]),
        });

        const { mes, mesText } = createMessageElement(dom);
        const pre = new dom.FakeElement('pre');
        const code = new dom.FakeElement('code');
        code.textContent = `<img src="data:image/png;base64,${'A'.repeat(10_000)}">`;
        pre.appendChild(code);
        mesText.appendChild(pre);

        pipeline.addCopyToCodeBlocks(fakeJQuery(mes));

        expect(code.getAttribute('data-code-wrap')).toBe('off');
        const actions = pre.children.find((child) => child.classList.contains('code-actions'));
        const wrapBtn = actions.children[0];
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
        expect(wrapBtn.classList.contains('is-active')).toBe(false);
        expect(wrapBtn.title).toBe('Enable word wrap');

        // User can still opt into wrapping manually
        wrapBtn.dispatchEvent({ type: 'click', stopPropagation: jest.fn() });
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.classList.contains('is-active')).toBe(true);
    });
});

function createRendererMessageTemplate(dom) {
    const mes = new dom.FakeElement('div');
    mes.classList.add('mes');
    const avatarWrap = new dom.FakeElement('div');
    avatarWrap.classList.add('avatar');
    const avatarImg = new dom.FakeHTMLImageElement();
    avatarWrap.appendChild(avatarImg);
    const chName = new dom.FakeElement('div');
    chName.classList.add('ch_name');
    const nameText = new dom.FakeElement('span');
    nameText.classList.add('name_text');
    chName.appendChild(nameText);
    const mesBias = new dom.FakeElement('div');
    mesBias.classList.add('mes_bias');
    const timestamp = new dom.FakeElement('span');
    timestamp.classList.add('timestamp');
    const mesIdDisplay = new dom.FakeElement('span');
    mesIdDisplay.classList.add('mesIDDisplay');
    const tokenDisplay = new dom.FakeElement('span');
    tokenDisplay.classList.add('tokenCounterDisplay');
    const mesTimer = new dom.FakeElement('span');
    mesTimer.classList.add('mes_timer');
    const mesPrompt = new dom.FakeElement('div');
    mesPrompt.classList.add('mes_prompt');
    mesPrompt.style.display = 'none';
    const mesText = new dom.FakeElement('div');
    mesText.classList.add('mes_text');
    const reasoningTitle = new dom.FakeElement('span');
    reasoningTitle.classList.add('mes_reasoning_header_title');
    mes.appendChild(avatarWrap);
    mes.appendChild(chName);
    mes.appendChild(mesBias);
    mes.appendChild(timestamp);
    mes.appendChild(mesIdDisplay);
    mes.appendChild(tokenDisplay);
    mes.appendChild(mesTimer);
    mes.appendChild(mesPrompt);
    mes.appendChild(reasoningTitle);
    mes.appendChild(mesText);
    return mes;
}

function createRendererHarness(dom, overrides = {}) {
    const chatRoot = new dom.FakeElement('div');
    chatRoot.setAttribute('id', 'chat');
    setGlobal('document', {
        body: new dom.FakeElement('body'),
        addEventListener: jest.fn(),
        createElement: (tag) => {
            if (tag === 'img') return new dom.FakeHTMLImageElement();
            if (tag === 'video') return new dom.FakeHTMLVideoElement();
            if (tag === 'audio') return new dom.FakeHTMLAudioElement();
            return new dom.FakeElement(tag);
        },
    });
    setGlobal('window', {
        addEventListener: jest.fn(),
        matchMedia: () => ({ matches: false }),
        innerWidth: 1024,
        innerHeight: 768,
    });
    const fakeJQuery = createFakeJQuery({
        __root: chatRoot,
        __createElement: (tag) => new dom.FakeElement(tag),
    });
    setGlobal('$', fakeJQuery);
    const messageTemplate = fakeJQuery(createRendererMessageTemplate(dom));
    const chatElement = fakeJQuery(chatRoot);

    const state = {
        chat: [],
        characters: [],
        userAvatar: 'user.png',
        thisChid: 0,
        thisEditMesId: undefined,
        itemizedPrompts: [],
        lastAutoScrollTop: null,
        mesForShowdownParse: undefined,
        powerUser: {
            auto_scroll_chat_to_bottom: true,
            auto_scroll_to_new_message_top: false,
            waifuMode: false,
            chat_truncation: 0,
            show_user_prompt_bias: false,
            user_prompt_bias: '',
            auto_fix_generated_markdown: true,
            encode_tags: false,
            allow_name2_display: true,
            timestamp_model_icon: false,
            reasoning: { prefix: '<think>', suffix: '</think>' },
        },
        ...overrides.state,
    };

    const calls = [];
    const MessageFormatter = {
        stage: {
            BEFORE_REGEX: 'beforeRegex',
            AFTER_REGEX: 'afterRegex',
            AFTER_MARKDOWN: 'afterMarkdown',
        },
        runStage: jest.fn((stage, text) => {
            calls.push(`stage:${stage}`);
            return text;
        }),
    };

    const host = {
        lodash: {
            range: (start, end, step = 1) => {
                const out = [];
                for (let i = start; i < end; i += step) out.push(i);
                return out;
            },
        },
        DOMPurify: {
            sanitize: jest.fn((html, cfg) => {
                calls.push(`sanitize:${cfg.ADD_TAGS.join(',')}`);
                return html;
            }),
        },
        SVGInject: jest.fn(async () => {}),
        moment: jest.fn((ts) => ({
            _ms: Number(ts),
            diff(other, unit, asFloat) {
                const delta = (this._ms - other._ms) / (unit === 'seconds' ? 1000 : 1);
                return asFloat ? delta : Math.trunc(delta);
            },
            format() {
                return `FMT(${this._ms})`;
            },
        })),
        COMMENT_NAME_DEFAULT: 'Comment',
        systemUserName: 'Luker System',
        defaultAvatar: 'img/ai4.png',
        systemAvatar: 'img/logo.png',
        MessageFormatter,
        regex_placement: {
            REASONING: 1,
            USER_INPUT: 2,
            SLASH_COMMAND: 3,
            AI_OUTPUT: 4,
        },
        getRegexedString: jest.fn((text) => {
            calls.push('regex');
            return text;
        }),
        fixMarkdown: jest.fn((text) => {
            calls.push('fixMarkdown');
            return text;
        }),
        canUseNegativeLookbehind: () => true,
        escapeHtml: (s) => String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        escapeRegex: (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        encodeStyleTags: jest.fn((html) => {
            calls.push('encodeStyleTags');
            return html.replace(/<style>([\s\S]*?)<\/style>/g, '<custom-style>$1</custom-style>');
        }),
        decodeStyleTags: jest.fn((html, opts) => {
            calls.push(`decodeStyleTags:${opts?.prefix ?? ''}`);
            return html.replace(/<custom-style>([\s\S]*?)<\/custom-style>/g, '<style>$1</style>');
        }),
        getConverter: () => ({
            makeHtml: jest.fn((text) => {
                calls.push('makeHtml');
                return `<p>${text}</p>`;
            }),
        }),
        setMesForShowdownParse: jest.fn((value) => {
            state.mesForShowdownParse = value;
            calls.push('setMesForShowdownParse');
        }),
        getChat: () => state.chat,
        getChatElement: () => chatElement,
        getMessageTemplate: () => messageTemplate,
        getPowerUser: () => state.powerUser,
        getCharacters: () => state.characters,
        getUserAvatar: () => state.userAvatar,
        getThisChid: () => state.thisChid,
        getThisEditMesId: () => state.thisEditMesId,
        getItemizedPrompts: () => state.itemizedPrompts,
        setLastAutoScrollTop: jest.fn((val) => {
            state.lastAutoScrollTop = val;
        }),
        substituteParams: jest.fn((text) => String(text).replace('{{char}}', 'Alice')),
        getThumbnailUrl: (type, name) => `/thumb/${type}/${name}`,
        timestampToMoment: () => ({ isValid: () => true, format: () => 'Jan 1 12:00' }),
        getLastMessageId: () => state.chat.length - 1,
        isElementInViewport: jest.fn(() => false),
        clamp: (n, min, max) => Math.max(min, Math.min(max, n)),
        delay: jest.fn(() => Promise.resolve()),
        applyCharacterTagsToMessageDivs: jest.fn(),
        applyStylePins: jest.fn(),
        updateBookmarkDisplay: jest.fn(),
        updateReasoningUI: jest.fn(),
        renderMessageCitations: jest.fn(),
        refreshSwipeButtons: jest.fn(),
        updateSwipeCounter: jest.fn(),
        updateEditArrowClasses: jest.fn(),
        appendMediaToMessage: jest.fn(),
        addCopyToCodeBlocks: jest.fn(),
        ...overrides.host,
    };

    const renderer = createMessageRenderer(host);
    return { renderer, host, state, calls, chatRoot, chatElement, messageTemplate, fakeJQuery };
}

describe('message renderer', () => {
    test('formatCharacterAvatar and getCharacterAvatar resolve character avatars and fall back to defaultAvatar', () => {
        const dom = installDomGlobals();
        const { renderer, state } = createRendererHarness(dom);
        state.characters = [
            { avatar: 'alice.png' },
            { avatar: 'none' },
            {},
        ];

        expect(formatCharacterAvatar('alice.png')).toBe('characters/alice.png');
        expect(renderer.formatCharacterAvatar('bob.png')).toBe('characters/bob.png');
        expect(renderer.getCharacterAvatar(0)).toBe('characters/alice.png');
        expect(renderer.getCharacterAvatar(1)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(2)).toBe('img/ai4.png');
        expect(renderer.getCharacterAvatar(99)).toBe('img/ai4.png');
    });

    test('formatGenerationTimer formats valid durations with optional TTFT, reasoning, and token rate and handles missing or invalid values', () => {
        const dom = installDomGlobals();
        const { renderer } = createRendererHarness(dom);

        expect(renderer.formatGenerationTimer(null, 2000, 10)).toEqual({});
        expect(renderer.formatGenerationTimer(1000, null, 10)).toEqual({});

        const full = renderer.formatGenerationTimer(1000, 3500, 50, 800, 250);
        expect(full.timerValue).toBe('2.5s');
        expect(full.timerTitle).toBe([
            'Generation queued: FMT(1000)',
            'Reply received: FMT(3500)',
            'Time to generate: 2.5 seconds',
            'Time to first token: 0.25 seconds',
            'Time to think: 0.8 seconds',
            'Token rate: 20.000 t/s',
        ].join('\n'));

        const minimal = renderer.formatGenerationTimer(1000, 2000, 0);
        expect(minimal.timerValue).toBe('1.0s');
        expect(minimal.timerTitle).not.toContain('Time to first token');
        expect(minimal.timerTitle).not.toContain('Time to think');
        expect(minimal.timerTitle).not.toContain('Token rate');

        const negative = renderer.formatGenerationTimer(5000, 2000, 10);
        expect(negative.timerValue).toBe('');
        expect(negative.timerTitle).toContain('Time to generate: -3 seconds');
    });

    test('messageFormatting preserves pipeline order, style-tag encode/decode, setMesForShowdownParse lifecycle, and isSystem handling', () => {
        const dom = installDomGlobals();
        const { renderer, host, state, calls } = createRendererHarness(dom);

        // Empty message returns early without updating mesForShowdownParse.
        expect(renderer.messageFormatting('', 'Alice', false, false, 0)).toBe('');
        expect(host.setMesForShowdownParse).not.toHaveBeenCalled();

        // Message 0 macro substitution mutates chat[0].mes when display_text does not match.
        state.chat = [
            { mes: 'Hello {{char}} "hi" <think>x</think> <style>p{color:red}</style> <code>a &amp; b</code>', is_system: false },
            { mes: 'User line', is_system: false },
        ];
        state.powerUser.user_prompt_bias = 'Prefix: ';
        state.powerUser.allow_name2_display = false;
        const formatted = renderer.messageFormatting(
            'Prefix: Hello {{char}} "hi" <think>x</think> <style>p{color:red}</style> <code>a &amp; b</code>',
            'Alice',
            false,
            false,
            0,
            { CUSTOM_FLAG: true },
            false,
        );

        expect(state.mesForShowdownParse).toContain('Hello Alice');
        expect(host.getRegexedString).toHaveBeenCalledWith(
            expect.not.stringContaining('Prefix: '),
            host.regex_placement.AI_OUTPUT,
            { characterOverride: 'Alice', isMarkdown: true, depth: 1 },
        );
        expect(host.DOMPurify.sanitize).toHaveBeenCalledWith(
            expect.stringContaining('<custom-style>p{color:red}</custom-style>'),
            expect.objectContaining({
                MESSAGE_SANITIZE: true,
                ADD_TAGS: ['custom-style'],
                CUSTOM_FLAG: true,
            }),
        );
        expect(formatted).toContain('<q>"hi"</q>');
        expect(formatted).toContain('&lt;think&gt;x&lt;/think&gt;');
        expect(formatted).toContain('<style>p{color:red}</style>');
        expect(formatted).toContain('<code>a & b</code>');
        expect(calls).toEqual([
            'setMesForShowdownParse',
            'stage:beforeRegex',
            'regex',
            'stage:afterRegex',
            'fixMarkdown',
            'makeHtml',
            'stage:afterMarkdown',
            'encodeStyleTags',
            'sanitize:custom-style',
            'decodeStyleTags:.mes_text ',
        ]);

        // System message owned by systemUserName skips regex and markdown conversion (fixMarkdown still runs when enabled).
        calls.length = 0;
        const sysOut = renderer.messageFormatting('System *raw*', 'Luker System', true, false, 1);
        expect(sysOut).toBe('System *raw*');
        expect(calls).toEqual([
            'setMesForShowdownParse',
            'fixMarkdown',
            'encodeStyleTags',
            'sanitize:custom-style',
            'decodeStyleTags:.mes_text ',
        ]);

        // Non-systemUserName hidden/comment message is normalized to isSystem=false and runs markdown.
        calls.length = 0;
        renderer.messageFormatting('Comment text', 'Comment', true, false, 1);
        expect(calls).toContain('makeHtml');
    });

    test('createModelIcon, updateMessageBlock, addOneMessage, and updateMessageElement render messages and preserve active editors', () => {
        const dom = installDomGlobals();
        class FakeImage {
            constructor() {
                this.src = '';
                this.title = '';
                const classes = new Set();
                this.classList = {
                    add: (...names) => names.forEach((n) => classes.add(n)),
                    contains: (n) => classes.has(n),
                };
            }
        }
        setGlobal('Image', FakeImage);

        const { renderer, host, state, chatRoot, fakeJQuery } = createRendererHarness(dom);
        const icon = renderer.createModelIcon('openai', 'gpt-test');
        expect(icon).toBeInstanceOf(FakeImage);
        expect(icon.classList.contains('icon-svg')).toBe(true);
        expect(icon.src).toBe('/img/openai.svg');
        expect(icon.title).toBe('openai - gpt-test');
        expect(renderer.createModelIcon('anthropic').title).toBe('anthropic');

        // addOneMessage supports forceId and insert:false without touching chatRoot.
        state.characters = [{ avatar: 'alice.png' }];
        state.chat = [{ name: 'Alice', mes: 'First', is_user: false, is_system: false, send_date: 1, extra: { token_count: 12, api: 'openai', model: 'm1' } }];
        const detached = renderer.addOneMessage(state.chat[0], { forceId: 4, insert: false });
        expect(detached.attr('mesid')).toBe('4');
        expect(detached.find('.tokenCounterDisplay').text()).toBe('12t');
        expect(detached.find('.timestamp').attr('title')).toBe('openai - m1');
        expect(chatRoot.children).toHaveLength(0);

        // updateMessageBlock re-renders .mes_text, then preserves active .edit_textarea.
        renderer.addOneMessage(state.chat[0], { forceId: 0, insert: true, scroll: false });
        renderer.updateMessageBlock(0, { ...state.chat[0], mes: 'Updated' });
        const renderedEl = fakeJQuery(chatRoot).find('[mesid="0"]');
        expect(renderedEl.find('.mes_text').html()).toContain('Updated');
        expect(host.renderMessageCitations).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), { sourcesLabel: 'Sources' });
        expect(host.addCopyToCodeBlocks).toHaveBeenCalled();
        expect(host.appendMediaToMessage).toHaveBeenCalled();

        const editor = new dom.FakeElement('textarea');
        editor.classList.add('edit_textarea');
        renderedEl.find('.mes_text').append(editor);
        renderer.updateMessageBlock(0, { ...state.chat[0], mes: 'ShouldNotOverwrite' });
        expect(renderedEl.find('.mes_text').html()).toContain('Updated');

        // updateMessageElement fills attributes, bias, and itemized prompt button.
        state.itemizedPrompts = [{ mesId: 0 }];
        const updatedEl = renderer.updateMessageElement(
            { name: 'Alice', mes: 'Body', is_user: false, is_system: false, send_date: 1, extra: { bias: 'Note', token_count: 5 } },
            { messageId: 0 },
        );
        expect(updatedEl.attr('mesid')).toBe('0');
        expect(updatedEl.find('.mes_bias').html()).toContain('Note');
        expect(updatedEl.find('.mes_prompt').get(0).style.display).toBe('');
        expect(host.updateSwipeCounter).toHaveBeenCalled();
    });

    test('scrollChatToBottom respects preference, tracks lastAutoScrollTop, and coalesces requestAnimationFrame including id 0', () => {
        const dom = installDomGlobals();
        const { renderer, host, state, chatRoot } = createRendererHarness(dom);
        chatRoot.scrollHeight = 1200;
        chatRoot.clientHeight = 500;
        chatRoot.scrollTop = 100;

        // Disabled auto-scroll is a no-op.
        state.powerUser.auto_scroll_chat_to_bottom = false;
        renderer.scrollChatToBottom();
        expect(chatRoot.scrollTop).toBe(100);
        expect(host.setLastAutoScrollTop).not.toHaveBeenCalled();

        // Immediate mode scrolls to bottom and records lastAutoScrollTop.
        state.powerUser.auto_scroll_chat_to_bottom = true;
        renderer.scrollChatToBottom();
        expect(chatRoot.scrollTop).toBe(700);
        expect(state.lastAutoScrollTop).toBe(700);

        // Deferred mode resolves rAF/cAF dynamically and cancels requestId === 0 properly.
        const scheduled = new Map();
        const ids = [0, 1];
        const raf = jest.fn((cb) => {
            const id = ids.shift();
            scheduled.set(id, cb);
            return id;
        });
        const caf = jest.fn((id) => {
            scheduled.delete(id);
        });
        setGlobal('requestAnimationFrame', raf);
        setGlobal('cancelAnimationFrame', caf);

        chatRoot.scrollHeight = 1600;
        renderer.scrollChatToBottom({ waitForFrame: true });
        renderer.scrollChatToBottom({ waitForFrame: true });
        expect(caf).toHaveBeenCalledWith(0);
        expect(scheduled.has(0)).toBe(false);
        expect(scheduled.has(1)).toBe(true);

        scheduled.get(1)();
        expect(chatRoot.scrollTop).toBe(1100);
        expect(state.lastAutoScrollTop).toBe(1100);
    });

    test('scrollOnMediaLoad waits for incomplete image and media elements before scrolling', () => {
        const dom = installDomGlobals();
        const { renderer, state, chatRoot } = createRendererHarness(dom);
        chatRoot.scrollHeight = 900;
        chatRoot.clientHeight = 400;
        chatRoot.scrollTop = 0;
        state.powerUser.auto_scroll_chat_to_bottom = true;

        const rafCallbacks = [];
        setGlobal('requestAnimationFrame', jest.fn((cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        }));
        setGlobal('cancelAnimationFrame', jest.fn());

        const block = new dom.FakeElement('div');
        block.classList.add('mes_block');
        const img = new dom.FakeHTMLImageElement();
        img.complete = false;
        const video = new dom.FakeHTMLVideoElement();
        video.readyState = dom.FakeHTMLMediaElement.HAVE_NOTHING;
        block.appendChild(img);
        block.appendChild(video);
        chatRoot.appendChild(block);

        renderer.scrollOnMediaLoad();
        expect(rafCallbacks).toHaveLength(0);

        img.dispatchEvent({ type: 'load' });
        expect(rafCallbacks).toHaveLength(0);

        video.dispatchEvent({ type: 'loadeddata' });
        expect(rafCallbacks).toHaveLength(1);
        rafCallbacks[0]();
        expect(chatRoot.scrollTop).toBe(500);
    });

    test('printMessages, redisplayChat, and showMoreMessages manage manualTruncationOverride stepping', async () => {
        const dom = installDomGlobals();
        const { renderer, host, state, chatRoot, fakeJQuery } = createRendererHarness(dom);
        state.characters = [{ avatar: 'alice.png' }];
        state.powerUser.chat_truncation = 2;
        state.chat = [0, 1, 2, 3, 4].map((i) => ({
            name: 'Alice',
            mes: `msg-${i}`,
            is_user: false,
            is_system: false,
            send_date: i + 1,
            extra: {},
        }));

        const emitSpy = jest.spyOn(eventSource, 'emit').mockResolvedValue(undefined);
        const rafCallbacks = [];
        setGlobal('requestAnimationFrame', jest.fn((cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        }));
        setGlobal('cancelAnimationFrame', jest.fn());

        // printMessages resets manualTruncationOverride and renders only the trailing 2 messages.
        await renderer.printMessages();
        expect(chatRoot.children.map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
            'show_more_messages',
            '3',
            '4',
        ]);
        expect(chatRoot.children.at(-1).classList.contains('last_mes')).toBe(true);
        expect(host.delay).toHaveBeenCalledWith(debounce_timeout.short);
        expect(host.applyCharacterTagsToMessageDivs).toHaveBeenCalledWith({ mesIds: [3, 4] });
        expect(host.refreshSwipeButtons).toHaveBeenCalledWith(false, false);
        expect(host.applyStylePins).toHaveBeenCalled();
        expect(host.updateEditArrowClasses).toHaveBeenCalled();

        // showMoreMessages sets manualTruncationOverride=true and steps backward by chat_truncation.
        host.isElementInViewport.mockReturnValue(true);
        chatRoot.scrollHeight = 400;
        await renderer.showMoreMessages();
        expect(chatRoot.children.map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
            'show_more_messages',
            '1',
            '2',
            '3',
            '4',
        ]);
        expect(emitSpy).toHaveBeenCalledWith(event_types.MORE_MESSAGES_LOADED);

        // Appending a new message while manualTruncationOverride is true does NOT truncate old DOM nodes.
        state.chat.push({ name: 'Alice', mes: 'msg-5', is_user: false, is_system: false, send_date: 6, extra: {} });
        renderer.addOneMessage(state.chat[5], { scroll: false });
        expect(fakeJQuery(chatRoot).children('.mes')).toHaveLength(5);

        // Loading the final remaining message removes #show_more_messages.
        await renderer.showMoreMessages();
        expect(chatRoot.children.map((el) => el.getAttribute('mesid'))).toEqual(['0', '1', '2', '3', '4', '5']);

        // Calling printMessages after chat clear resets manualTruncationOverride so addOneMessage truncates again.
        chatRoot.children.length = 0;
        await renderer.printMessages();
        expect(fakeJQuery(chatRoot).children('.mes')).toHaveLength(2);
        state.chat.push({ name: 'Alice', mes: 'msg-6', is_user: false, is_system: false, send_date: 7, extra: {} });
        renderer.addOneMessage(state.chat[6], { scroll: false });
        expect(fakeJQuery(chatRoot).children('.mes')).toHaveLength(2);
        expect(chatRoot.children.map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
            'show_more_messages',
            '5',
            '6',
        ]);
    });
});
