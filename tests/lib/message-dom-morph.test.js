/**
 * @jest-environment jsdom
 */

import { afterEach, describe, expect, test } from '@jest/globals';
import { createStreamingProcessorClass } from '../../public/scripts/generation/streaming-processor.js';
import { morphMessageHtml } from '../../public/scripts/lib/message-dom-morph.js';
import { chat } from '../../public/scripts/state/chat-session-store.js';
import { applyStreamFadeIn } from '../../public/scripts/util/stream-fadein.js';

afterEach(() => {
    chat.length = 0;
    document.body.innerHTML = '';
});

function createContainer(initialHtml = '') {
    const el = document.createElement('div');
    el.className = 'mes_text';
    el.dataset.testMarker = 'keep';
    if (initialHtml) {
        el.innerHTML = initialHtml;
    }
    document.body.appendChild(el);
    return el;
}

describe('lib/message-dom-morph', () => {
    test('keeps user-opened <details> open and preserves DOM node identity across streaming frames', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>内心-苏婉晴</summary><p>第一句</p></details><p>正文开始</p>');
        const detailsBefore = container.querySelector('details');
        expect(detailsBefore).not.toBeNull();
        expect(detailsBefore.open).toBe(false);
        expect(detailsBefore.ownerDocument).toBe(document);

        // User clicks to expand during streaming.
        detailsBefore.open = true;

        morphMessageHtml(container, '<details><summary>内心-苏婉晴</summary><p>第一句，第二句</p></details><p>正文开始，继续流式输出中……</p>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.textContent).toContain('第二句');
        expect(container.textContent).toContain('继续流式输出中');
        expect(container.dataset.testMarker).toBe('keep');
    });

    test('preserves open state across unclosed streaming <details> followed by closed HTML', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>背景剧情</summary>尚未闭合的内容');
        const detailsBefore = container.querySelector('details');
        detailsBefore.open = true;

        morphMessageHtml(container, '<details><summary>背景剧情</summary>尚未闭合的内容已补全</details><p>后续段落</p>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.textContent).toContain('已补全');
        expect(container.querySelector('p')?.textContent).toBe('后续段落');
    });

    test('keeps user-closed <details open> closed across subsequent updates', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details open><summary>状态栏</summary><p>HP 100</p></details>');
        const details = container.querySelector('details');
        expect(details.open).toBe(true);

        // User manually collapses a default-open block.
        details.open = false;

        morphMessageHtml(container, '<details open><summary>状态栏</summary><p>HP 95</p></details>');
        expect(container.querySelector('details')).toBe(details);
        expect(details.open).toBe(false);
        expect(details.textContent).toContain('HP 95');
    });

    test('follows template default open changes when the user has not toggled the block', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>面板</summary><p>v1</p></details>');
        const details = container.querySelector('details');
        expect(details.open).toBe(false);

        // Template switches default to open while untouched by the user.
        morphMessageHtml(container, '<details open><summary>面板</summary><p>v2</p></details>');
        expect(container.querySelector('details')).toBe(details);
        expect(details.open).toBe(true);

        // Template switches back to closed while still untouched.
        morphMessageHtml(container, '<details><summary>面板</summary><p>v3</p></details>');
        expect(details.open).toBe(false);

        // Once the user opens it, keep it open even if the template stays closed.
        details.open = true;
        morphMessageHtml(container, '<details><summary>面板</summary><p>v4</p></details>');
        expect(details.open).toBe(true);
    });

    test('preserves user state on pre-existing DOM rendered before first morph (e.g. continue)', () => {
        const container = createContainer(
            '<details><summary>默认闭合</summary><p>a</p></details>'
            + '<details open><summary>默认展开</summary><p>b</p></details>',
        );
        const [first, second] = container.querySelectorAll('details');
        first.open = true;
        second.open = false;

        morphMessageHtml(
            container,
            '<details><summary>默认闭合</summary><p>a+</p></details>'
            + '<details open><summary>默认展开</summary><p>b+</p></details>',
        );

        const [firstAfter, secondAfter] = container.querySelectorAll('details');
        expect(firstAfter).toBe(first);
        expect(secondAfter).toBe(second);
        expect(firstAfter.open).toBe(true);
        expect(secondAfter.open).toBe(false);
    });

    test('does not misapply open state when a new <details> or paragraph is inserted before an open block', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>内心-苏婉晴</summary><p>内容</p></details>');
        const targetDetails = container.querySelector('details');
        targetDetails.open = true;

        morphMessageHtml(
            container,
            '<p>前置旁白</p>'
            + '<details><summary>前置思考</summary><p>新插入</p></details>'
            + '<details><summary>内心-苏婉晴</summary><p>内容更新</p></details>',
        );

        const allDetails = Array.from(container.querySelectorAll('details'));
        expect(allDetails).toHaveLength(2);
        expect(allDetails[0].querySelector('summary')?.textContent).toBe('前置思考');
        expect(allDetails[0].open).toBe(false);
        expect(allDetails[1]).toBe(targetDetails);
        expect(allDetails[1].open).toBe(true);
        expect(allDetails[1].textContent).toContain('内容更新');
    });

    test('preserves live <details> node and open state when wrapped into a new parent element', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details class="custom-stb-hxz-group"><summary>处 境</summary><p>云巅</p></details>');
        const detailsBefore = container.querySelector('details');
        detailsBefore.open = true;

        morphMessageHtml(
            container,
            '<div class="custom-stb-hxz"><div class="custom-stb-hxz-left">'
            + '<details class="custom-stb-hxz-group"><summary>处 境</summary><p>云巅之上</p></details>'
            + '</div></div>',
        );

        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.parentElement?.className).toBe('custom-stb-hxz-left');
    });

    test('preserves open state while <summary> text itself is still streaming longer', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>内心</summary><p>...</p></details>');
        const detailsBefore = container.querySelector('details');
        detailsBefore.open = true;

        morphMessageHtml(container, '<details><summary>内心-苏婉晴</summary><p>更多内容</p></details>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.querySelector('summary')?.textContent).toBe('内心-苏婉晴');
    });

    test('preserves open state when a bare <details> gains a <summary> on a later frame', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details>先输出的内容</details>');
        const detailsBefore = container.querySelector('details');
        detailsBefore.open = true;

        morphMessageHtml(container, '<details><summary>思考</summary>先输出的内容补充</details>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
    });

    test('does not leak open state to an unrelated replacement <details> with a different or missing summary', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>内心-苏婉晴</summary><p>旧内容</p></details>');
        container.querySelector('details').open = true;

        morphMessageHtml(container, '<details><summary>背景剧情</summary><p>新块</p></details>');
        const replaced = container.querySelector('details');
        expect(replaced.querySelector('summary')?.textContent).toBe('背景剧情');
        expect(replaced.open).toBe(false);

        replaced.open = true;
        morphMessageHtml(container, '<details><p>无标题裸块</p></details>');
        expect(container.querySelector('details')?.open).toBe(false);
    });

    test('tracks duplicate-summary <details> blocks independently by occurrence order', () => {
        const container = createContainer();

        const frame1 = '<details><summary>详情</summary><p>一</p></details><details><summary>详情</summary><p>二</p></details>';
        morphMessageHtml(container, frame1);
        const [first, second] = container.querySelectorAll('details');
        second.open = true;

        const frame2 = '<details><summary>详情</summary><p>一</p></details><details><summary>详情</summary><p>二更新</p></details><details><summary>详情</summary><p>三</p></details>';
        morphMessageHtml(container, frame2);

        const all = Array.from(container.querySelectorAll('details'));
        expect(all).toHaveLength(3);
        expect(all[0]).toBe(first);
        expect(all[0].open).toBe(false);
        expect(all[1]).toBe(second);
        expect(all[1].open).toBe(true);
        expect(all[2].open).toBe(false);
    });

    test('preserves independent open states for nested <details> blocks', () => {
        const container = createContainer();

        const makeHtml = (tail) => (
            '<details><summary>角色状态</summary>'
            + '<details><summary>道 心</summary><p>稳固</p></details>'
            + `<details><summary>衣 饰</summary><p>青衫${tail}</p></details>`
            + '</details>'
        );
        morphMessageHtml(container, makeHtml(''));

        const [outer, inner1, inner2] = container.querySelectorAll('details');
        outer.open = true;
        inner1.open = false;
        inner2.open = true;

        morphMessageHtml(container, makeHtml('，袖口绣云纹'));

        const [outerAfter, inner1After, inner2After] = container.querySelectorAll('details');
        expect(outerAfter).toBe(outer);
        expect(inner1After).toBe(inner1);
        expect(inner2After).toBe(inner2);
        expect(outerAfter.open).toBe(true);
        expect(inner1After.open).toBe(false);
        expect(inner2After.open).toBe(true);
        expect(inner2After.textContent).toContain('袖口绣云纹');
    });

    test('honors explicit id attributes on <details> even if summary text changes completely', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details id="panel-status"><summary>Loading...</summary><p>step 1</p></details>');
        const detailsBefore = container.querySelector('#panel-status');
        detailsBefore.open = true;

        morphMessageHtml(container, '<p>intro</p><details id="panel-status"><summary>Ready</summary><p>step 2</p></details>');
        const detailsAfter = container.querySelector('#panel-status');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
    });

    test('applyStreamFadeIn preserves <details> state while segmenting streamed text', () => {
        const container = createContainer();

        applyStreamFadeIn(container, '<details><summary>内心-林清雪</summary><p>你好 世界</p></details><p>正文</p>');
        const detailsBefore = container.querySelector('details');
        expect(detailsBefore).not.toBeNull();
        expect(container.querySelectorAll('.text_segment').length).toBeGreaterThan(0);

        detailsBefore.open = true;

        applyStreamFadeIn(container, '<details><summary>内心-林清雪</summary><p>你好 世界 更多文字</p></details><p>正文 延续</p>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.textContent).toContain('更多文字');
        expect(container.querySelectorAll('.text_segment').length).toBeGreaterThan(0);
    });

    test('cleanly resets post-processed code blocks while keeping open <details> intact', () => {
        const container = createContainer();

        morphMessageHtml(container, '<details><summary>笔记</summary><p>内容</p></details><pre><code class="language-js">const x = 1;</code></pre>');
        const details = container.querySelector('details');
        details.open = true;

        // Simulate addCopyToCodeBlocks mutating <pre> / <code>.
        const pre = container.querySelector('pre');
        const code = pre.querySelector('code');
        pre.classList.add('code-block-with-actions');
        code.classList.add('hljs');
        code.dataset.codeWrap = 'on';
        const actions = document.createElement('div');
        actions.className = 'code-actions';
        pre.appendChild(actions);

        morphMessageHtml(container, '<details><summary>笔记</summary><p>内容更新</p></details><pre><code class="language-js">const x = 2;</code></pre>');

        expect(container.querySelector('details')).toBe(details);
        expect(details.open).toBe(true);
        expect(container.querySelector('.code-actions')).toBeNull();
        expect(container.querySelector('pre')?.classList.contains('code-block-with-actions')).toBe(false);
        expect(container.querySelector('code')?.textContent).toBe('const x = 2;');
    });

    test('handles empty html safely', () => {
        const container = createContainer('<details open><summary>A</summary><p>x</p></details>');
        morphMessageHtml(container, '');
        expect(container.innerHTML).toBe('');
    });

    test('preserves media-pipeline variant src, lazy hints, hibernation box, and deferred video state across streaming updates', () => {
        const container = createContainer();

        morphMessageHtml(
            container,
            '<p><img src="/user/images/hero.png" alt="hero"></p>'
            + '<p><img src="/user/images/offscreen.png" alt="offscreen"></p>'
            + '<p><video src="/user/images/clip.mp4" controls></video></p>',
        );

        const [heroImg, offscreenImg] = container.querySelectorAll('img');
        const videoEl = container.querySelector('video');

        // Simulate media-pipeline optimizing the inline image with a width variant + lazy hints.
        heroImg.dataset.originalSrc = '/user/images/hero.png';
        heroImg.setAttribute('src', '/user/images/hero.png?w=640');
        heroImg.setAttribute('loading', 'lazy');
        heroImg.setAttribute('decoding', 'async');
        heroImg.setAttribute('fetchpriority', 'low');

        // Simulate media-pipeline hibernating an offscreen image.
        offscreenImg.dataset.originalSrc = '/user/images/offscreen.png';
        offscreenImg.dataset.lukerHibernatedSrc = '/user/images/offscreen.png?w=640';
        offscreenImg.dataset.lukerHibernatedBox = '1';
        offscreenImg.dataset.lukerPrevAspectRatio = '';
        offscreenImg.dataset.lukerPrevWidth = '';
        offscreenImg.style.aspectRatio = '16 / 9';
        offscreenImg.style.width = '400px';
        offscreenImg.removeAttribute('src');
        offscreenImg.setAttribute('loading', 'lazy');
        offscreenImg.setAttribute('decoding', 'async');
        offscreenImg.setAttribute('fetchpriority', 'low');

        // Simulate media-pipeline deferring an inline video.
        videoEl.dataset.lazyMediaSource = '/user/images/clip.mp4';
        videoEl.dataset.lazyMediaPreload = 'metadata';
        videoEl.setAttribute('preload', 'none');
        videoEl.removeAttribute('src');

        morphMessageHtml(
            container,
            '<p><img src="/user/images/hero.png" alt="hero"></p>'
            + '<p><img src="/user/images/offscreen.png" alt="offscreen"></p>'
            + '<p><video src="/user/images/clip.mp4" controls></video></p>'
            + '<p>继续流式输出……</p>',
        );

        const [heroAfter, offscreenAfter] = container.querySelectorAll('img');
        const videoAfter = container.querySelector('video');

        expect(heroAfter).toBe(heroImg);
        expect(heroAfter.getAttribute('src')).toBe('/user/images/hero.png?w=640');
        expect(heroAfter.dataset.originalSrc).toBe('/user/images/hero.png');
        expect(heroAfter.getAttribute('loading')).toBe('lazy');
        expect(heroAfter.getAttribute('decoding')).toBe('async');
        expect(heroAfter.getAttribute('fetchpriority')).toBe('low');

        expect(offscreenAfter).toBe(offscreenImg);
        expect(offscreenAfter.hasAttribute('src')).toBe(false);
        expect(offscreenAfter.dataset.originalSrc).toBe('/user/images/offscreen.png');
        expect(offscreenAfter.dataset.lukerHibernatedSrc).toBe('/user/images/offscreen.png?w=640');
        expect(offscreenAfter.dataset.lukerHibernatedBox).toBe('1');
        expect(offscreenAfter.style.aspectRatio).toBe('16 / 9');
        expect(offscreenAfter.style.width).toBe('400px');

        expect(videoAfter).toBe(videoEl);
        expect(videoAfter.hasAttribute('src')).toBe(false);
        expect(videoAfter.dataset.lazyMediaSource).toBe('/user/images/clip.mp4');
        expect(videoAfter.dataset.lazyMediaPreload).toBe('metadata');
        expect(videoAfter.getAttribute('preload')).toBe('none');
    });

    test('replaces managed media attributes when the underlying image URL actually changes', () => {
        const container = createContainer();

        morphMessageHtml(container, '<img src="/user/images/a.png">');
        const img = container.querySelector('img');
        img.dataset.originalSrc = '/user/images/a.png';
        img.setAttribute('src', '/user/images/a.png?w=640');
        img.setAttribute('loading', 'lazy');

        morphMessageHtml(container, '<img src="/user/images/b.png">');
        const imgAfter = container.querySelector('img');
        expect(imgAfter).toBe(img);
        expect(imgAfter.getAttribute('src')).toBe('/user/images/b.png');
        expect(imgAfter.hasAttribute('data-original-src')).toBe(false);
        expect(imgAfter.hasAttribute('loading')).toBe(false);

        // Switching to explicit ?original=1 also counts as a logical source change.
        imgAfter.dataset.originalSrc = '/user/images/b.png';
        imgAfter.setAttribute('src', '/user/images/b.png?w=640');
        morphMessageHtml(container, '<img src="/user/images/b.png?original=1">');
        expect(imgAfter.getAttribute('src')).toBe('/user/images/b.png?original=1');
        expect(imgAfter.hasAttribute('data-original-src')).toBe(false);
    });

    test('guards against DOM clobbering on form elements with name="id"', () => {
        const container = createContainer();

        morphMessageHtml(
            container,
            '<form><input name="id" value="clobbered"></form>'
            + '<details><summary>折叠块</summary><p>v1</p></details>',
        );
        const details = container.querySelector('details');
        details.open = true;

        morphMessageHtml(
            container,
            '<form><input name="id" value="clobbered"></form>'
            + '<details><summary>折叠块</summary><p>v2</p></details>',
        );

        expect(container.querySelector('details')).toBe(details);
        expect(details.open).toBe(true);
    });

    test('preserves nested <details> nodes and independent states when wrapped into a new parent', () => {
        const container = createContainer();

        morphMessageHtml(
            container,
            '<details><summary>外层</summary>'
            + '<details><summary>内层A</summary><p>a1</p></details>'
            + '<details><summary>内层B</summary><p>b1</p></details>'
            + '</details>',
        );
        const [outer, innerA, innerB] = container.querySelectorAll('details');
        outer.open = true;
        innerA.open = true;
        innerB.open = false;

        morphMessageHtml(
            container,
            '<div class="wrapper"><details><summary>外层</summary>'
            + '<details><summary>内层A</summary><p>a2</p></details>'
            + '<details><summary>内层B</summary><p>b2</p></details>'
            + '</details></div>',
        );

        const [outerAfter, innerAAfter, innerBAfter] = container.querySelectorAll('details');
        expect(outerAfter).toBe(outer);
        expect(innerAAfter).toBe(innerA);
        expect(innerBAfter).toBe(innerB);
        expect(outerAfter.open).toBe(true);
        expect(innerAAfter.open).toBe(true);
        expect(innerBAfter.open).toBe(false);
    });

    test('applyStreamFadeIn preserves open state while <summary> is still streaming', () => {
        const container = createContainer();

        applyStreamFadeIn(container, '<details><summary>内心</summary><p>第1句</p></details>');
        const detailsBefore = container.querySelector('details');
        detailsBefore.open = true;

        applyStreamFadeIn(container, '<details><summary>内心-苏婉晴</summary><p>第1句 第2句</p></details>');
        const detailsAfter = container.querySelector('details');
        expect(detailsAfter).toBe(detailsBefore);
        expect(detailsAfter.open).toBe(true);
        expect(detailsAfter.querySelector('summary')?.textContent).toBe('内心-苏婉晴');
    });

    test.each([false, true])('StreamingProcessor.onProgressStreaming preserves <details> state when stream_fade_in=%s', async (streamFadeIn) => {
        const chatEl = document.createElement('div');
        chatEl.id = 'chat';
        chatEl.innerHTML = '<div class="mes" mesid="0"><div class="mes_text"></div><div class="mes_timer"></div></div>';
        document.body.appendChild(chatEl);

        chat.push({
            name: 'Assistant',
            is_user: false,
            is_system: false,
            mes: '',
            extra: {},
        });

        class FakeReasoningHandler {
            constructor() {
                this.reasoning = '';
            }
            async process() {}
            updateDom() {}
            getDuration() {
                return null;
            }
        }

        const StreamingProcessor = createStreamingProcessorClass({
            ReasoningHandler: FakeReasoningHandler,
            applyStreamFadeIn,
            morphMessageHtml,
            cleanUpMessage: ({ getMessage }) => getMessage,
            countOccurrences: () => 0,
            formatGenerationTimer: () => ({ timerValue: '1.0s', timerTitle: '1.0s' }),
            getChatTransitionEpoch: () => 1,
            getPowerUser: () => ({
                stream_fade_in: streamFadeIn,
                message_token_count_enabled: false,
            }),
            isOdd: (n) => n % 2 === 1,
            messageFormatting: (text) => text,
            scrollChatToBottom: () => {},
            setFirstSwipe: () => {},
        });

        const processor = new StreamingProcessor('normal', false, new Date(), '', null);
        processor.setFirstSwipe = () => {};

        await processor.onProgressStreaming(0, '<details><summary>内心-苏婉晴</summary><p>第一段</p></details><p>正文1</p>', false);
        const mesText = chatEl.querySelector('.mes_text');
        const detailsBefore = mesText.querySelector('details');
        expect(detailsBefore).not.toBeNull();
        expect(detailsBefore.open).toBe(false);

        detailsBefore.open = true;

        await processor.onProgressStreaming(0, '<details><summary>内心-苏婉晴</summary><p>第一段 补充</p></details><p>正文1 正文2</p>', false);
        expect(mesText.querySelector('details')).toBe(detailsBefore);
        expect(detailsBefore.open).toBe(true);

        await processor.onProgressStreaming(0, '<details><summary>内心-苏婉晴</summary><p>第一段 补充</p></details><p>正文1 正文2 完结</p>', true);
        expect(mesText.querySelector('details')).toBe(detailsBefore);
        expect(detailsBefore.open).toBe(true);
        expect(mesText.textContent).toContain('完结');
    });
});
