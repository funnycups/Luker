// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 编排增强 · 奶人版「预制方案」主视图。
// 只保留 1 个总开关 + 3 张开箱预制卡片 + 按需双跑冲突托管条 + 1 行大白话模型说明
// + 底部切到高级版入口，完全屏蔽流程图、节点编辑器、Skills 矩阵与底层调参。

import { h, clear, put } from '../../../../lens-shared/util.js';
import { i18n, i18nFormat } from '../i18n.js';
import { icon } from '../icons.js';
import { button, switchControl, emptyState } from '../ui/components.js';
import {
    ORCHESTRATOR_SIMPLE_PRESETS,
    matchOrchestratorSimplePreset,
    applyOrchestratorSimplePreset,
} from '../simple-presets.js';
import { renderMemoryConflictCard } from './conflict-guard.js';
import { renderCustomPackSection } from '../../../../lens-shared/preset-pack-modal.js';
import { PRESET_PACKS_CHANGED_EVENT, setActiveCustomPackId } from '../../../../lib/preset-pack.js';

export function createSimpleView(app) {
    const el = h('div', { class: 'ol-simple' });
    let busy = false;

    const getCtx = () => globalThis.Luker?.getContext?.() || null;

    function switchToAdvanced() {
        const ctx = getCtx();
        if (typeof ctx?.workbench?.setUiMode === 'function') {
            ctx.workbench.setUiMode('advanced');
            return;
        }
        app.setUiMode?.('advanced');
    }

    async function handleToggleEnabled(nextValue) {
        if (busy || typeof app.source.setEnabled !== 'function') return;
        busy = true;
        try {
            await app.source.setEnabled(Boolean(nextValue));
            await app.reload();
        } catch (err) {
            app.notify(String(err?.message || err), { error: true });
        } finally {
            busy = false;
        }
    }

    async function handleApplyPreset(preset) {
        if (busy) return;
        busy = true;
        try {
            const applied = await applyOrchestratorSimplePreset(preset.id, getCtx());
            if (applied) {
                setActiveCustomPackId(getCtx(), 'orchestrator', '');
                app.notify(i18nFormat('Switched to: ${0}', applied.title()));
                await app.reload();
            }
        } catch (err) {
            app.notify(String(err?.message || err), { error: true });
        } finally {
            busy = false;
        }
    }

    const onPacksChanged = () => {
        if (el.isConnected && !busy) render();
    };
    globalThis.addEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);

    function render() {
        clear(el);
        const snap = app.snapshot();
        if (!snap) {
            put(el, emptyState('layers', i18n('Reading orchestration settings…')));
            return;
        }
        const ctx = getCtx();
        const enabled = Boolean(snap.enabled);
        const activePresetId = enabled ? matchOrchestratorSimplePreset(ctx) : '';
        const isCustomActive = enabled && !activePresetId;

        // 1. 顶部总开关卡片
        const headerCard = h('section', { class: 'ol-simple-header' },
            h('div', { class: 'ol-simple-header-main' },
                switchControl(i18n('Enable orchestration boost'), enabled, (on) => void handleToggleEnabled(on)),
                h('span', {
                    class: `ol-simple-status${enabled ? ' is-on' : ''}`,
                    text: enabled ? i18n('Enabled') : i18n('Off'),
                })),
            h('p', {
                class: 'ol-simple-header-desc',
                text: i18n('Pick an out-of-the-box preset below to give the AI extra plot planning and review before replying.'),
            }));

        // 2. 与记忆图双跑冲突守卫（仅冲突时自动亮出）
        const conflictCard = enabled
            ? renderMemoryConflictCard({
                ctx,
                mode: snap.mode,
                profile: snap.profile,
                onResolved: () => void app.reload(),
                notify: app.notify,
            })
            : null;

        // 3. 三张开箱即用大白话预制卡片
        const presetCards = ORCHESTRATOR_SIMPLE_PRESETS.map((preset) => {
            const isActive = activePresetId === preset.id;
            const tags = typeof preset.tags === 'function' ? preset.tags() : [];
            return h('button', {
                type: 'button',
                class: `ol-simple-card${isActive ? ' is-active' : ''}`,
                'aria-pressed': String(isActive),
                onClick: () => void handleApplyPreset(preset),
            },
            h('div', { class: 'ol-simple-card-head' },
                h('span', { class: 'ol-simple-card-title', text: preset.title() }),
                h('span', {
                    class: `ol-simple-badge is-${isActive ? 'active' : (preset.badgeTone || 'neutral')}`,
                    text: isActive ? i18n('Currently active') : preset.badge(),
                })),
            h('p', { class: 'ol-simple-card-desc', text: preset.desc() }),
            tags.length
                ? h('div', { class: 'ol-simple-tags' }, tags.map(t => h('span', { class: 'ol-simple-tag', text: t })))
                : null);
        });

        const presetsSection = h('section', { class: 'ol-simple-section' },
            h('h3', { class: 'ol-simple-heading', text: i18n('Out-of-the-box presets') }),
            isCustomActive
                ? h('p', {
                    class: 'ol-simple-custom-note',
                    text: i18n('Currently using a custom Advanced configuration. Click any preset below to switch back to an out-of-the-box setup.'),
                })
                : null,
            h('div', { class: 'ol-simple-grid' }, presetCards));

        // 4. 编排社区与自定义预设导入 / 导出区
        const customPacksSection = h('section', { class: 'ol-simple-section' },
            renderCustomPackSection({
                ctx,
                kind: 'orchestrator',
                toast: (msg, opts) => app.notify?.(msg, opts),
                onApplied: async () => {
                    await app.reload?.();
                },
                onChanged: () => render(),
            }));

        // 5. 一行极简大白话模型说明
        const modelHint = h('div', { class: 'ol-simple-model-hint' },
            icon('sparkle', { size: 14 }),
            h('span', {
                text: i18n('Scouting and organizing automatically use your global background model, while writing prose automatically uses your main chat model.'),
            }));

        // 6. 底部安静的切到高级版入口
        const footer = h('footer', { class: 'ol-simple-footer' },
            h('span', {
                class: 'ol-simple-footer-text',
                text: i18n('Need to edit the workflow graph, manage Skills, write custom tools, or tune per-agent models?'),
            }),
            button(i18n('Switch to Advanced'), () => switchToAdvanced(), { className: 'ol-btn-sm ol-btn-ghost' }));

        put(el, headerCard, conflictCard, presetsSection, customPacksSection, modelHint, footer);
    }

    return {
        el,
        render,
        destroy() {
            globalThis.removeEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);
        },
    };
}
