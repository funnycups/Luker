// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版「画图预设」主屏视图：
// 展示 3 套一眼懂的大白话出图预制卡片 + 1 行画图服务连接状态 + 打开画室试画入口 + 切高级版轻引导。

import { h, clear, put } from '../../../../lens-shared/util.js';
import { icon } from '../icons.js';
import {
    SD_SIMPLE_PRESETS,
    applySdSimplePreset,
    inspectSdConnectionStatus,
    matchSdSimplePreset,
    openSdExtensionSettings,
    sdSimpleText,
} from '../simple-presets.js';
import { getWorkbenchApi } from '../../../../lens-shared/workbench-api.js';

export function createSimplePresetsView(app) {
    const el = h('div', {
        class: 'sdlens-view sdlens-presets',
        dataset: { sdView: 'presets' },
    });

    function render() {
        clear(el);
        const ctx = app.getContext?.();
        const activeId = matchSdSimplePreset(ctx);
        const conn = inspectSdConnectionStatus(ctx);

        const cards = SD_SIMPLE_PRESETS.map((preset) => {
            const active = preset.id === activeId;
            const title = preset.title(ctx);
            const desc = preset.desc(ctx);
            const badgeText = preset.badge(ctx);
            const badgeToneClass = preset.badgeTone === 'ok'
                ? 'is-ok'
                : (preset.badgeTone === 'warn' ? 'is-warn' : 'is-neutral');

            return h('button', {
                type: 'button',
                class: `sdlens-preset-card ${active ? 'is-active' : ''}`.trim(),
                dataset: { sdPreset: preset.id },
                'aria-pressed': String(active),
                onClick: () => {
                    const applied = applySdSimplePreset(preset.id, app.getContext?.());
                    if (applied) {
                        app.toast(`${sdSimpleText('appliedToastPrefix', ctx)}${applied.title(ctx)}`);
                        render();
                    }
                },
            },
            h('div', { class: 'sdlens-preset-head' },
                h('span', { class: 'sdlens-preset-title', text: title }),
                h('div', { class: 'sdlens-preset-badges' },
                    active ? h('span', { class: 'sdlens-preset-badge is-active', text: sdSimpleText('activeBadge', ctx) }) : null,
                    badgeText ? h('span', { class: `sdlens-preset-badge ${badgeToneClass}`, text: badgeText }) : null)),
            h('p', { class: 'sdlens-preset-desc', text: desc }));
        });

        const connCard = h('div', {
            class: `sdlens-simple-conn ${conn.configured ? 'is-ready' : 'is-missing'}`,
            dataset: { sdRole: 'connection-status' },
        },
        h('div', { class: 'sdlens-simple-conn-text' },
            icon(conn.configured ? 'check' : 'alert', { size: 15 }),
            h('span', {
                text: conn.configured
                    ? `${sdSimpleText('connReadyPrefix', ctx)}${conn.sourceLabel}`
                    : sdSimpleText('connMissing', ctx),
            })),
        h('button', {
            type: 'button',
            class: `lw-btn lw-btn-sm ${conn.configured ? '' : 'lw-btn-primary'}`.trim(),
            dataset: { sdRole: 'open-sd-settings' },
            text: conn.configured
                ? sdSimpleText('connAdjustSettings', ctx)
                : sdSimpleText('connOpenSettings', ctx),
            onClick: () => {
                openSdExtensionSettings(app.hostApp);
            },
        }));

        const ctaBar = h('div', { class: 'sdlens-simple-cta' },
            h('button', {
                type: 'button',
                class: 'lw-btn lw-btn-primary',
                dataset: { sdRole: 'open-studio-now' },
                onClick: () => app.switchView('studio'),
            },
            icon('image', { size: 15 }),
            h('span', { text: sdSimpleText('openStudioCta', ctx) })));

        const footer = h('div', { class: 'sdlens-simple-foot' },
            h('span', { class: 'sdlens-simple-foot-text', text: sdSimpleText('footerPrompt', ctx) }),
            h('button', {
                type: 'button',
                class: 'lw-btn lw-btn-sm',
                dataset: { sdRole: 'switch-advanced' },
                text: sdSimpleText('switchAdvanced', ctx),
                onClick: () => {
                    const liveCtx = app.getContext?.();
                    if (typeof app.hostApp?.setUiMode === 'function') {
                        app.hostApp.setUiMode('advanced');
                    } else {
                        getWorkbenchApi(liveCtx)?.setUiMode?.('advanced');
                    }
                },
            }));

        put(
            el,
            h('div', { class: 'sdlens-presets-wrap' },
                h('div', { class: 'sdlens-presets-head' },
                    h('h2', { class: 'sdlens-presets-title', text: sdSimpleText('heading', ctx) }),
                    h('p', { class: 'sdlens-presets-sub', text: sdSimpleText('subtitle', ctx) })),
                h('div', { class: 'sdlens-presets-grid' }, cards),
                connCard,
                ctaBar,
                footer),
        );
    }

    return {
        el,
        show() {
            render();
        },
        destroy() {
            clear(el);
        },
    };
}
