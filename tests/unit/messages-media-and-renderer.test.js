/**
 * @jest-environment jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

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
import {
    appRuntimeState,
    lastAutoScrollTop,
    mesForShowdownParse,
    resetAllRuntimeStores,
    setCharacters,
    setChat,
    setConverter,
    setLastAutoScrollTop,
    setMesForShowdownParse,
    setThisChid,
    setThisEditMesId,
} from '../../public/scripts/state/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadRealJQuery() {
    const jqSource = fs.readFileSync(
        path.resolve(__dirname, '../../public/lib/jquery-3.5.1.min.js'),
        'utf8',
    );
    const factory = new Function('window', 'document', jqSource);
    factory.call(window, window, document);
    globalThis.jQuery = window.jQuery;
    globalThis.$ = window.$;
}

loadRealJQuery();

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

function defineScrollDimensions(el, { scrollHeight = 0, clientHeight = 0, scrollTop = 0 } = {}) {
    Object.defineProperty(el, 'scrollHeight', {
        configurable: true,
        writable: true,
        value: scrollHeight,
    });
    Object.defineProperty(el, 'clientHeight', {
        configurable: true,
        writable: true,
        value: clientHeight,
    });
    el.scrollTop = scrollTop;
}

function mountMediaTemplatesAndChat() {
    document.body.innerHTML = `
        <div id="chat"></div>
        <div id="message_image_template" style="display:none">
            <div class="mes_img_container"><img class="mes_img" /></div>
        </div>
        <div id="message_video_template" style="display:none">
            <div class="mes_video_container"><video class="mes_video"></video></div>
        </div>
        <div id="message_audio_template" style="display:none">
            <div class="mes_audio_container"><audio class="mes_audio"></audio></div>
        </div>
        <div id="message_gallery_controls" style="display:none">
            <div class="mes_img_swipes"><span class="mes_img_swipe_counter"></span></div>
        </div>
        <div id="message_file_template" style="display:none">
            <div class="mes_file_container">
                <span class="mes_file_name"></span>
                <span class="mes_file_size"></span>
            </div>
        </div>
    `;
    return document.getElementById('chat');
}

function createMessageElement() {
    const mes = document.createElement('div');
    mes.className = 'mes';
    mes.innerHTML = `
        <div class="mes_text"></div>
        <div class="mes_media_wrapper"></div>
        <div class="mes_file_wrapper"></div>
    `;
    return {
        mes,
        mesText: mes.querySelector('.mes_text'),
        mediaWrapper: mes.querySelector('.mes_media_wrapper'),
        fileWrapper: mes.querySelector('.mes_file_wrapper'),
    };
}

beforeEach(() => {
    resetAllRuntimeStores();
    document.body.innerHTML = '';
    window.matchMedia = () => ({ matches: false });
    jest.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
});

afterEach(() => {
    resetAllRuntimeStores();
    $(document).off('click pointerdown');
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
        document.body.innerHTML = '<div id="chat"></div>';
        const powerUser = { media_display: MEDIA_DISPLAY.GALLERY, message_media_lazy_load: true };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: jest.fn(),
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => powerUser,
            getChatElement: () => $('#chat'),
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

    test('lazy-loading pipeline defers, observes, activates, honors data-no-lazy-media, and reuses observers', async () => {
        const ioInstances = [];
        class StubIntersectionObserver {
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
        setGlobal('IntersectionObserver', StubIntersectionObserver);

        const chatRoot = mountMediaTemplatesAndChat();
        const powerUser = { media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: true };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: jest.fn(),
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => powerUser,
            getChatElement: () => $('#chat'),
        });

        expect(pipeline.isMessageMediaLazyLoadEnabled()).toBe(true);
        powerUser.message_media_lazy_load = false;
        expect(pipeline.isMessageMediaLazyLoadEnabled()).toBe(false);
        powerUser.message_media_lazy_load = true;

        // Image hints and deferred loading lifecycle on connected real DOM element.
        const img = document.createElement('img');
        chatRoot.appendChild(img);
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
        const video = document.createElement('video');
        const videoLoadSpy = jest.spyOn(video, 'load');
        chatRoot.appendChild(video);
        pipeline.prepareMessageMediaElement(video, { sourceUrl: '/vid/lazy.mp4', preserveExistingSource: false });
        expect(video.preload).toBe('none');
        expect(video.dataset.lazyMediaPreload).toBe('metadata');
        expect(video.getAttribute('src')).toBeNull();
        expect(videoLoadSpy).toHaveBeenCalledTimes(1);

        pipeline.activateDeferredMessageMedia(video);
        expect(video.preload).toBe('metadata');
        expect(video.getAttribute('src')).toBe('/vid/lazy.mp4');
        expect(videoLoadSpy).toHaveBeenCalledTimes(2);
        expect(video.dataset.lazyMediaActive).toBe('true');
        expect(video.dataset.lazyMediaPreload).toBeUndefined();

        // Opt-out via [data-no-lazy-media] skips deferral and keeps eager loading.
        const optOutContainer = document.createElement('div');
        optOutContainer.setAttribute('data-no-lazy-media', '');
        const eagerImg = document.createElement('img');
        const eagerVideo = document.createElement('video');
        optOutContainer.appendChild(eagerImg);
        optOutContainer.appendChild(eagerVideo);
        expect(pipeline.shouldSkipMessageMediaLazyLoad(eagerImg)).toBe(true);
        expect(pipeline.shouldSkipMessageMediaLazyLoad(img)).toBe(false);

        pipeline.applyMessageMediaHints(eagerImg);
        expect(eagerImg.getAttribute('loading')).toBeNull();
        pipeline.prepareMessageMediaElement(eagerImg, { sourceUrl: '/img/eager.png' });
        expect(eagerImg.getAttribute('src')).toBe('/img/eager.png');
        expect(eagerImg.dataset.lazyMediaSource).toBeUndefined();

        pipeline.applyMessageMediaHints(eagerVideo);
        expect(eagerVideo.preload).toBe('metadata');

        // Existing source is preserved when preserveExistingSource=true.
        const existingImg = document.createElement('img');
        existingImg.setAttribute('src', '/img/existing.png');
        pipeline.prepareMessageMediaElement(existingImg, { preserveExistingSource: true });
        expect(existingImg.getAttribute('src')).toBe('/img/existing.png');
        expect(existingImg.dataset.lazyMediaSource).toBeUndefined();

        // Tree discovery across real DocumentFragment and real MutationObserver.
        const { mes, mesText, mediaWrapper } = createMessageElement();
        const textImg = document.createElement('img');
        const wrapperVid = document.createElement('video');
        textImg.setAttribute('src', '/img/in-text.png');
        wrapperVid.setAttribute('src', '/vid/in-wrap.mp4');
        mesText.appendChild(textImg);
        mediaWrapper.appendChild(wrapperVid);
        const fragment = document.createDocumentFragment();
        fragment.appendChild(mes);
        expect(pipeline.getMessageMediaTargets(fragment)).toEqual([textImg, wrapperVid]);
        expect(pipeline.getMessageMediaTargets(textImg)).toEqual([textImg]);
        expect(pipeline.getMessageMediaTargets(null)).toEqual([]);

        pipeline.ensureMessageMediaMutationObserver();
        const addedImg = document.createElement('img');
        addedImg.setAttribute('src', '/img/added.png');
        const addedText = document.createElement('div');
        addedText.className = 'mes_text';
        addedText.appendChild(addedImg);
        chatRoot.appendChild(addedText);
        await Promise.resolve();
        expect(addedImg.loading).toBe('lazy');
        expect(addedImg.getAttribute('src')).toBe('/img/added.png');

        // Shared observer instances remain reused across repeated calls on the same pipeline.
        expect(pipeline.getMessageMediaObserver()).toBe(ioInstances[0]);
        expect(ioInstances).toHaveLength(1);
    });

    test('appendMediaToMessage renders list and gallery attachments, files, data/blob URLs, and adjusts scroll', async () => {
        const chatRoot = mountMediaTemplatesAndChat();
        defineScrollDimensions(chatRoot, { scrollHeight: 1000, scrollTop: 200 });
        const chatElement = $('#chat');

        const audioPlayerInstances = [];
        class StubAudioPlayer {
            constructor(audioEl, containerEl) {
                audioPlayerInstances.push({ audioEl, containerEl });
            }
        }

        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const powerUser = { media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: false };
        const pipeline = createMessageMediaPipeline({
            hljs: { highlightElement: jest.fn() },
            AudioPlayer: StubAudioPlayer,
            copyText: jest.fn(),
            delay: () => Promise.resolve(),
            humanFileSize: (bytes) => `${bytes} bytes`,
            getPowerUser: () => powerUser,
            getChatElement: () => chatElement,
        });

        // List mode with image (relative URL encoded), data URL, video, audio, unknown type, and files.
        const { mes, mesText, mediaWrapper, fileWrapper } = createMessageElement();
        chatRoot.appendChild(mes);
        const mesElement = $(mes);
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
        expect(fileWrapper.children[0].querySelector('.mes_file_name').textContent).toBe('report.txt');
        expect(fileWrapper.children[0].querySelector('.mes_file_size').textContent).toBe('42 bytes');
        expect(mediaWrapper.children).toHaveLength(5);

        const img0 = mediaWrapper.children[0].querySelector('.mes_img');
        const img1 = mediaWrapper.children[1].querySelector('.mes_img');
        const vid2 = mediaWrapper.children[2].querySelector('.mes_video');
        const aud3 = mediaWrapper.children[3].querySelector('.mes_audio');
        const img4 = mediaWrapper.children[4].querySelector('.mes_img');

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
        const galleryMsgEl = createMessageElement();
        chatRoot.appendChild(galleryMsgEl.mes);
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
        }, $(galleryMsgEl.mes), SCROLL_BEHAVIOR.KEEP);
        chatRoot.scrollHeight = 1200;
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(galleryMsgEl.mes.getAttribute('data-media-display')).toBe(MEDIA_DISPLAY.GALLERY);
        expect(galleryMsgEl.mediaWrapper.children).toHaveLength(1);
        const container = galleryMsgEl.mediaWrapper.children[0];
        expect(container.classList.contains('img_swipes')).toBe(true);
        expect(container.getAttribute('data-index')).toBe('1');
        expect(container.querySelector('.mes_img_swipe_counter').textContent).toBe('2/2');
        expect(chatRoot.scrollTop).toBe(100);

        // Empty media path clears wrapper and respects SCROLL_BEHAVIOR.NONE.
        chatRoot.scrollTop = 75;
        pipeline.appendMediaToMessage({ extra: { media: [] } }, $(galleryMsgEl.mes), SCROLL_BEHAVIOR.NONE);
        expect(galleryMsgEl.mediaWrapper.children).toHaveLength(0);
        expect(chatRoot.scrollTop).toBe(75);
    });

    test('addCopyToCodeBlocks highlights code, wires wrap toggle and copy actions in pre, and resolves toastr dynamically per call', async () => {
        mountMediaTemplatesAndChat();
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
            getChatElement: () => $('#chat'),
        });

        const { mes, mesText } = createMessageElement();
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = 'console.log(42);';
        pre.appendChild(code);
        mesText.appendChild(pre);

        pipeline.addCopyToCodeBlocks($(mes));

        expect(hljs.highlightElement).toHaveBeenCalledWith(code);
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(code.children).toHaveLength(0);
        expect(pre.classList.contains('code-block-with-actions')).toBe(true);

        const actions = pre.querySelector(':scope > .code-actions');
        expect(actions).not.toBeNull();
        expect(actions.children).toHaveLength(2);

        const [wrapBtn, copyBtn] = [...actions.children];
        expect(wrapBtn.tagName).toBe('BUTTON');
        expect(wrapBtn.classList.contains('code-wrap-toggle')).toBe(true);
        expect(wrapBtn.classList.contains('code-action-btn')).toBe(true);
        expect(wrapBtn.classList.contains('interactable')).toBe(true);
        expect(wrapBtn.classList.contains('is-active')).toBe(true);
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.title).toBe('Disable word wrap');

        // Clicking wrap toggle flips soft wrapping off and back on without bubbling
        const wrapClickOff = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
        const wrapStopOffSpy = jest.spyOn(wrapClickOff, 'stopPropagation');
        wrapBtn.dispatchEvent(wrapClickOff);
        expect(wrapStopOffSpy).toHaveBeenCalledTimes(1);
        expect(code.getAttribute('data-code-wrap')).toBe('off');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
        expect(wrapBtn.classList.contains('is-active')).toBe(false);
        expect(wrapBtn.title).toBe('Enable word wrap');

        const wrapClickOn = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
        wrapBtn.dispatchEvent(wrapClickOn);
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.classList.contains('is-active')).toBe(true);

        expect(copyBtn.tagName).toBe('BUTTON');
        expect(copyBtn.classList.contains('code-copy')).toBe(true);
        expect(copyBtn.classList.contains('code-action-btn')).toBe(true);
        expect(copyBtn.classList.contains('interactable')).toBe(true);
        expect(copyBtn.title).toBe('Copy code');

        const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
        const stopPropSpy = jest.spyOn(clickEvent, 'stopPropagation');
        copyBtn.dispatchEvent(clickEvent);
        expect(stopPropSpy).toHaveBeenCalledTimes(1);

        // Secondary pointer button (right-click) must not trigger copy
        const rightPointerUp = new Event('pointerup', { bubbles: true });
        Object.defineProperty(rightPointerUp, 'button', { value: 2 });
        copyBtn.dispatchEvent(rightPointerUp);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(copyText).not.toHaveBeenCalled();

        // Swap globalThis.toastr AFTER pipeline creation and button wiring.
        setGlobal('toastr', replacedToastr);
        const primaryPointerUp = new Event('pointerup', { bubbles: true });
        Object.defineProperty(primaryPointerUp, 'button', { value: 0 });
        copyBtn.dispatchEvent(primaryPointerUp);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(copyText).toHaveBeenCalledWith('console.log(42);');
        expect(initialToastr.info).not.toHaveBeenCalled();
        expect(replacedToastr.info).toHaveBeenCalledWith('Copied!', '', { timeOut: 2000 });

        // Calling addCopyToCodeBlocks again on the same element is idempotent.
        pipeline.addCopyToCodeBlocks($(mes));
        expect(pre.querySelectorAll(':scope > .code-actions')).toHaveLength(1);
    });

    test('addCopyToCodeBlocks defaults very long single-line code blocks to unwrapped while allowing manual toggle', () => {
        mountMediaTemplatesAndChat();

        const hljs = { highlightElement: jest.fn() };
        const pipeline = createMessageMediaPipeline({
            hljs,
            AudioPlayer: jest.fn(),
            copyText: jest.fn(async () => {}),
            delay: () => Promise.resolve(),
            humanFileSize: (n) => `${n} B`,
            getPowerUser: () => ({ media_display: MEDIA_DISPLAY.LIST, message_media_lazy_load: true }),
            getChatElement: () => $('#chat'),
        });

        const { mes, mesText } = createMessageElement();
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = `<img src="data:image/png;base64,${'A'.repeat(10_000)}">`;
        pre.appendChild(code);
        mesText.appendChild(pre);

        pipeline.addCopyToCodeBlocks($(mes));

        expect(code.getAttribute('data-code-wrap')).toBe('off');
        const actions = pre.querySelector(':scope > .code-actions');
        const wrapBtn = actions.children[0];
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
        expect(wrapBtn.classList.contains('is-active')).toBe(false);
        expect(wrapBtn.title).toBe('Enable word wrap');

        // User can still opt into wrapping manually
        wrapBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        expect(code.getAttribute('data-code-wrap')).toBe('on');
        expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
        expect(wrapBtn.classList.contains('is-active')).toBe(true);
    });
});

function createRendererHarness(overrides = {}) {
    document.body.innerHTML = `
        <div id="chat"></div>
        <div id="message_template" style="display:none">
            <div class="mes">
                <div class="avatar"><img /></div>
                <div class="ch_name"><span class="name_text"></span></div>
                <div class="mes_bias"></div>
                <span class="timestamp"></span>
                <span class="mesIDDisplay"></span>
                <span class="tokenCounterDisplay"></span>
                <span class="mes_timer"></span>
                <div class="mes_prompt" style="display: none;"></div>
                <span class="mes_reasoning_header_title"></span>
                <div class="mes_text"></div>
            </div>
        </div>
    `;
    const chatRoot = document.getElementById('chat');
    const messageTemplate = $('#message_template .mes');
    const chatElement = $('#chat');

    const initial = {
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

    setChat(initial.chat);
    setCharacters(initial.characters);
    setThisChid(initial.thisChid);
    setThisEditMesId(initial.thisEditMesId);
    setLastAutoScrollTop(initial.lastAutoScrollTop);
    setMesForShowdownParse(initial.mesForShowdownParse);

    const state = {
        get chat() { return appRuntimeState.chatSession.chat; },
        set chat(v) { setChat(v); },
        get characters() { return appRuntimeState.characterCatalog.characters; },
        set characters(v) { setCharacters(v); },
        userAvatar: initial.userAvatar,
        get thisChid() { return appRuntimeState.characterCatalog.this_chid; },
        set thisChid(v) { setThisChid(v); },
        get thisEditMesId() { return appRuntimeState.chatSession.this_edit_mes_id; },
        set thisEditMesId(v) { setThisEditMesId(v); },
        itemizedPrompts: initial.itemizedPrompts,
        get lastAutoScrollTop() { return appRuntimeState.chatSession.lastAutoScrollTop; },
        set lastAutoScrollTop(v) { setLastAutoScrollTop(v); },
        get mesForShowdownParse() { return appRuntimeState.uiShell.mesForShowdownParse; },
        set mesForShowdownParse(v) { setMesForShowdownParse(v); },
        powerUser: initial.powerUser,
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

    setConverter({
        makeHtml: jest.fn((text) => {
            calls.push('makeHtml');
            return `<p>${text}</p>`;
        }),
    });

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
        getChatElement: () => chatElement,
        getMessageTemplate: () => messageTemplate,
        getPowerUser: () => state.powerUser,
        getUserAvatar: () => state.userAvatar,
        getItemizedPrompts: () => state.itemizedPrompts,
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
    return { renderer, host, state, calls, chatRoot, chatElement, messageTemplate };
}

describe('message renderer', () => {
    test('formatCharacterAvatar and getCharacterAvatar resolve character avatars and fall back to defaultAvatar', () => {
        const { renderer, state } = createRendererHarness();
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
        const { renderer } = createRendererHarness();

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
        const { renderer, host, state, calls } = createRendererHarness();

        // Empty message returns early without updating mesForShowdownParse.
        expect(renderer.messageFormatting('', 'Alice', false, false, 0)).toBe('');
        expect(mesForShowdownParse).toBeUndefined();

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
        expect(mesForShowdownParse).toBe('System *raw*');
        expect(calls).toEqual([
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
        const { renderer, host, state, chatRoot } = createRendererHarness();
        const icon = renderer.createModelIcon('openai', 'gpt-test');
        expect(icon).toBeInstanceOf(HTMLImageElement);
        expect(icon.classList.contains('icon-svg')).toBe(true);
        expect(icon.getAttribute('src')).toBe('/img/openai.svg');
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
        const renderedEl = $(chatRoot).find('[mesid="0"]');
        expect(renderedEl.find('.mes_text').html()).toContain('Updated');
        expect(host.renderMessageCitations).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), { sourcesLabel: 'Sources' });
        expect(host.addCopyToCodeBlocks).toHaveBeenCalled();
        expect(host.appendMediaToMessage).toHaveBeenCalled();

        const editor = document.createElement('textarea');
        editor.className = 'edit_textarea';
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
        expect(updatedEl.find('.mes_prompt').get(0).style.display).not.toBe('none');
        expect(host.updateSwipeCounter).toHaveBeenCalled();
    });

    test('scrollChatToBottom respects preference, tracks lastAutoScrollTop, and coalesces requestAnimationFrame including id 0', () => {
        const { renderer, state, chatRoot } = createRendererHarness();
        defineScrollDimensions(chatRoot, { scrollHeight: 1200, clientHeight: 500, scrollTop: 100 });

        // Disabled auto-scroll is a no-op.
        state.powerUser.auto_scroll_chat_to_bottom = false;
        renderer.scrollChatToBottom();
        expect(chatRoot.scrollTop).toBe(100);
        expect(lastAutoScrollTop).toBeNull();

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
        const { renderer, state, chatRoot } = createRendererHarness();
        defineScrollDimensions(chatRoot, { scrollHeight: 900, clientHeight: 400, scrollTop: 0 });
        state.powerUser.auto_scroll_chat_to_bottom = true;

        const rafCallbacks = [];
        setGlobal('requestAnimationFrame', jest.fn((cb) => {
            rafCallbacks.push(cb);
            return rafCallbacks.length;
        }));
        setGlobal('cancelAnimationFrame', jest.fn());

        const block = document.createElement('div');
        block.className = 'mes_block';
        const img = document.createElement('img');
        Object.defineProperty(img, 'complete', { configurable: true, value: false });
        const video = document.createElement('video');
        Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_NOTHING });
        block.appendChild(img);
        block.appendChild(video);
        chatRoot.appendChild(block);

        renderer.scrollOnMediaLoad();
        expect(rafCallbacks).toHaveLength(0);

        img.dispatchEvent(new Event('load'));
        expect(rafCallbacks).toHaveLength(0);

        video.dispatchEvent(new Event('loadeddata'));
        expect(rafCallbacks).toHaveLength(1);
        rafCallbacks[0]();
        expect(chatRoot.scrollTop).toBe(500);
    });

    test('printMessages, redisplayChat, and showMoreMessages manage manualTruncationOverride stepping', async () => {
        const { renderer, host, state, chatRoot } = createRendererHarness();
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
        expect(Array.from(chatRoot.children).map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
            'show_more_messages',
            '3',
            '4',
        ]);
        expect(Array.from(chatRoot.children).at(-1).classList.contains('last_mes')).toBe(true);
        expect(host.delay).toHaveBeenCalledWith(debounce_timeout.short);
        expect(host.applyCharacterTagsToMessageDivs).toHaveBeenCalledWith({ mesIds: [3, 4] });
        expect(host.refreshSwipeButtons).toHaveBeenCalledWith(false, false);
        expect(host.applyStylePins).toHaveBeenCalled();
        expect(host.updateEditArrowClasses).toHaveBeenCalled();

        // showMoreMessages sets manualTruncationOverride=true and steps backward by chat_truncation.
        host.isElementInViewport.mockReturnValue(true);
        defineScrollDimensions(chatRoot, { scrollHeight: 400, scrollTop: 0 });
        await renderer.showMoreMessages();
        expect(Array.from(chatRoot.children).map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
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
        expect($(chatRoot).children('.mes')).toHaveLength(5);

        // Loading the final remaining message removes #show_more_messages.
        await renderer.showMoreMessages();
        expect(Array.from(chatRoot.children).map((el) => el.getAttribute('mesid'))).toEqual(['0', '1', '2', '3', '4', '5']);

        // Calling printMessages after chat clear resets manualTruncationOverride so addOneMessage truncates again.
        chatRoot.innerHTML = '';
        await renderer.printMessages();
        expect($(chatRoot).children('.mes')).toHaveLength(2);
        state.chat.push({ name: 'Alice', mes: 'msg-6', is_user: false, is_system: false, send_date: 7, extra: {} });
        renderer.addOneMessage(state.chat[6], { scroll: false });
        expect($(chatRoot).children('.mes')).toHaveLength(2);
        expect(Array.from(chatRoot.children).map((el) => el.getAttribute('id') || el.getAttribute('mesid'))).toEqual([
            'show_more_messages',
            '5',
            '6',
        ]);
    });
});
