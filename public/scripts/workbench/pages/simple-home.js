// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版工作台首页（Simple Home）：
//   1. 开箱预制方案（2×2 卡片网格，一键套用并高亮当前生效）
//   2. 常用功能直达（记忆图 / 联网搜索 / 画图画室 / 编排增强，实时展示大白话当前预设 + 直达各模块奶人版）
//   3. 基础配置（后台辅助模型与拒答覆写预设、入口样式三选一、切高级版轻引导）

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../lens-shared/util.js';
import { switchControl } from '../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { button, link, pillTag, select, segmented } from '../ui/components.js';
import { SIMPLE_PRESET_BUNDLES, listSearchSimplePresets } from '../simple-presets.js';
import { renderCustomPackSection } from '../../lens-shared/preset-pack-modal.js';
import { PRESET_PACKS_CHANGED_EVENT, setActiveCustomPackId } from '../../lib/preset-pack.js';

const FEATURE_META = {
    memory: {
        title: () => i18n('Memory Graph'),
        iconName: 'memory',
        tone: 'memory',
        wsId: 'memory',
    },
    search_tools: {
        title: () => i18n('Web Search'),
        iconName: 'globe',
        tone: 'other',
        wsId: '',
    },
    sd: {
        title: () => i18n('Drawing Studio'),
        iconName: 'image',
        tone: 'sd',
        wsId: 'sd',
    },
    orch: {
        title: () => i18n('Orchestration Boost'),
        iconName: 'orch',
        tone: 'orch',
        wsId: 'orch',
    },
};

const FEATURE_ORDER = ['memory', 'search_tools', 'sd', 'orch'];

export function createSimpleHomePage(app) {
    const el = h('div', { class: 'wb-page wb-simple-home' });
    let choices = null;
    let choicesVersion = 0;
    let auxDetailsOpen = false;

    function choicesSignature(data) {
        if (!data) return '';
        return JSON.stringify([
            data.connections || [],
            data.presets || [],
            data.auxiliary?.connection || '',
            data.auxiliary?.preset || '',
        ]);
    }

    async function ensureChoices() {
        const ver = ++choicesVersion;
        const prevSig = choicesSignature(choices);
        try {
            const loaded = await app.source.listAiChoices?.();
            if (ver !== choicesVersion) return;
            choices = loaded || { connections: [], presets: [], auxiliary: { connection: '', preset: '' } };
            if (String(choices?.auxiliary?.preset || '').trim()) {
                auxDetailsOpen = true;
            }
        } catch {
            if (ver !== choicesVersion) return;
            if (!choices) {
                choices = { connections: [], presets: [], auxiliary: { connection: '', preset: '' } };
            }
        }
        if (el.isConnected && choicesSignature(choices) !== prevSig) paint();
    }

    function openFocusedFeature(wsId) {
        if (!wsId) return;
        void app.open({
            ws: wsId,
            chrome: 'focused',
            returnTo: {
                label: i18n('Back to Simple Home'),
                onReturn: () => {
                    void app.open({ page: 'simple', chrome: 'full' });
                },
            },
        });
    }

    function presetsSection() {
        const activeId = app.matchSimplePreset?.() || '';
        const cards = SIMPLE_PRESET_BUNDLES.map((bundle) => {
            const active = bundle.id === activeId;
            const title = bundle.title();
            const badgeText = bundle.badge?.() || '';
            const tags = typeof bundle.tags === 'function' ? bundle.tags() : [];
            return h('button', {
                type: 'button',
                class: `wb-sh-preset ${active ? 'is-active' : ''}`.trim(),
                style: { '--tone': `var(--wb-t-${bundle.tone || 'preset'})` },
                dataset: { preset: bundle.id },
                'aria-pressed': String(active),
                onClick: () => {
                    const applied = app.applySimplePreset?.(bundle.id);
                    if (applied) {
                        setActiveCustomPackId(globalThis.Luker?.getContext?.(), 'bundle', '');
                        app.toast(i18nFormat('Applied preset "${0}"', applied.title()));
                        paint();
                    }
                },
            },
            h('div', { class: 'wb-sh-preset-head' },
                h('span', { class: 'wb-sh-preset-title', text: title }),
                h('div', { class: 'wb-sh-preset-badges' },
                    active ? pillTag(i18n('Active now'), 'ok') : null,
                    badgeText ? pillTag(badgeText, bundle.badgeTone === 'neutral' ? '' : bundle.badgeTone) : null)),
            h('p', { class: 'wb-sh-preset-desc', text: bundle.desc() }),
            tags.length
                ? h('div', { class: 'wb-sh-preset-tags' }, tags.map(t => h('span', { class: 'wb-sh-tag', text: t })))
                : null);
        });

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head' },
                h('h2', { class: 'wb-h2', text: i18n('Out-of-the-box presets') }),
                h('p', { class: 'wb-sub', text: i18n('Pick a ready-made setup with one click without losing your existing data') })),
            h('div', { class: 'wb-sh-presets' }, cards));
    }

    function featuresSection() {
        const rawList = app.quickFeatures?.() || [];
        const byId = new Map(rawList.map(item => [item.id, item]));
        const ordered = FEATURE_ORDER.map(id => byId.get(id)).filter(Boolean);
        if (!ordered.length) return null;

        const ctrl = app.readSimpleControls?.() || { functionCalling: true };
        const modInfo = app.describeModuleSimplePresets?.() || {};

        const rows = ordered.map((feat) => {
            const meta = FEATURE_META[feat.id] || {
                title: () => feat.label,
                iconName: 'mark',
                tone: feat.tone || 'other',
                wsId: feat.wsId || '',
            };
            const titleText = meta.title();
            const info = modInfo[feat.id] || {
                enabled: Boolean(feat.enabled),
                presetId: feat.enabled ? 'active' : 'off',
                statusText: feat.enabled ? i18n('Active now') : i18n('Not enabled'),
            };
            const isSearch = feat.id === 'search_tools';
            const needsFnCall = isSearch && feat.enabled && !ctrl.functionCalling;
            const needsTavilyKey = isSearch && info.presetId === 'pro-key' && !info.hasTavilyKey;

            const actionControls = [];
            if (isSearch) {
                actionControls.push(segmented(
                    listSearchSimplePresets(),
                    info.presetId === 'custom' ? '' : info.presetId,
                    (v) => {
                        app.applySearchSimplePreset?.(v);
                        paint();
                    },
                    { ariaLabel: i18n('Search preset'), className: 'is-sm wb-sh-search-seg' },
                ));
            } else {
                const toggle = switchControl(
                    '',
                    Boolean(feat.enabled),
                    (next) => {
                        app.toggleQuickFeature?.(feat.id, next);
                        paint();
                    },
                    { className: 'wb-sh-switch' },
                );
                toggle.setAttribute('aria-label', i18nFormat('Toggle ${0}', titleText));
                if (meta.wsId) {
                    actionControls.push(button(
                        i18n('Presets & view'),
                        () => openFocusedFeature(meta.wsId),
                        { small: true, className: 'wb-sh-open-btn' },
                    ));
                }
                actionControls.push(toggle);
            }

            return h('div', {
                class: `wb-sh-feat ${feat.enabled ? 'is-on' : ''} ${needsFnCall ? 'is-alert' : ''}`.trim(),
                style: { '--tone': `var(--wb-t-${meta.tone})` },
                dataset: { feature: feat.id },
            },
            h('div', { class: 'wb-sh-feat-top' },
                h('span', { class: 'wb-sh-feat-icon', 'aria-hidden': 'true' }, icon(meta.iconName, { size: 17 })),
                h('div', { class: 'wb-sh-feat-info' },
                    h('div', { class: 'wb-sh-feat-title' },
                        h('span', { text: titleText }),
                        pillTag(info.statusText, info.enabled ? 'ok' : '')),
                    h('div', { class: 'wb-note', text: feat.note })),
                h('div', { class: 'wb-sh-feat-ctl' }, ...actionControls)),
            needsFnCall
                ? h('div', { class: 'wb-sh-alert', role: 'alert' },
                    h('span', { class: 'wb-sh-alert-text' },
                        icon('alert', { size: 14 }),
                        h('span', { text: i18n('Function Calling is off — Web Search cannot be invoked by the AI yet') })),
                    button(i18n('Enable Function Calling'), () => {
                        app.setFunctionCalling?.(true);
                        app.toast(i18n('Function Calling enabled'));
                        paint();
                    }, { small: true, danger: true }))
                : null,
            needsTavilyKey
                ? h('div', { class: 'wb-sh-warn', role: 'status' },
                    h('span', { class: 'wb-sh-alert-text' },
                        icon('alert', { size: 14 }),
                        h('span', { text: i18n('Tavily search API key is not configured yet') })),
                    button(i18n('Configure Search API Key'), () => {
                        app.openSearchKeySettings?.();
                    }, { small: true }))
                : null);
        });

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head' },
                h('h2', { class: 'wb-h2', text: i18n('Quick features') }),
                h('p', { class: 'wb-sub', text: i18n('Quickly toggle everyday capabilities or jump straight into their dedicated view') })),
            h('div', { class: 'wb-sh-feats' }, rows));
    }

    function basicSetupSection() {
        const ctrl = app.readSimpleControls?.() || {};
        const auxProfile = String(ctrl.auxiliaryProfile ?? choices?.auxiliary?.connection ?? '').trim();
        const auxPreset = String(ctrl.auxiliaryPreset ?? choices?.auxiliary?.preset ?? '').trim();
        const connNames = [...(choices?.connections || [])];
        if (auxProfile && !connNames.includes(auxProfile)) connNames.push(auxProfile);
        const presetNames = [...(choices?.presets || [])];
        if (auxPreset && !presetNames.includes(auxPreset)) presetNames.push(auxPreset);

        const entryMode = typeof app.entryMode === 'function' ? app.entryMode() : 'topbar';

        const auxSelect = select(
            [
                { value: '', label: i18n('Follow current main chat model') },
                ...connNames.map(name => ({ value: name, label: name })),
            ],
            auxProfile,
            (v) => {
                if (typeof app.setAuxiliaryApiConfig === 'function') {
                    void app.setAuxiliaryApiConfig({ profileName: v });
                } else {
                    app.setAuxiliaryAi?.({ profile: v });
                }
                if (choices) {
                    choices.auxiliary = { ...(choices.auxiliary || {}), connection: v };
                }
                app.toast(i18n('Auxiliary model updated'));
                paint();
            },
            { ariaLabel: i18n('Background auxiliary model (shared)'), follow: true },
        );

        const auxPresetSelect = select(
            [
                { value: '', label: i18n('Built-in clean tool template (zero setup)') },
                ...presetNames.map(name => ({ value: name, label: name })),
            ],
            auxPreset,
            (v) => {
                if (typeof app.setAuxiliaryApiConfig === 'function') {
                    void app.setAuxiliaryApiConfig({ presetName: v });
                } else {
                    app.setAuxiliaryAi?.({ preset: v });
                }
                if (choices) {
                    choices.auxiliary = { ...(choices.auxiliary || {}), preset: v };
                }
                app.toast(i18n('Auxiliary preset updated'));
                paint();
            },
            { ariaLabel: i18n('Override preset if model refuses (optional)'), follow: true },
        );

        const manageApiBtn = button(
            i18n('Manage / Add API'),
            () => app.go('api'),
            { iconName: 'plug', small: true, className: 'wb-sh-api-btn' },
        );

        const entrySeg = segmented(
            [
                { value: 'topbar', label: i18n('Top bar icon') },
                { value: 'pill', label: i18n('Floating ball') },
                { value: 'menu', label: i18n('Menu only') },
            ],
            entryMode,
            (v) => {
                app.setEntryMode?.(v);
                paint();
            },
            { ariaLabel: i18n('Quick entry style') },
        );

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head' },
                h('h2', { class: 'wb-h2', text: i18n('Basic setup (set once)') })),
            h('div', { class: 'wb-sh-setup' },
                h('div', { class: 'wb-sh-setup-row wb-sh-setup-row-aux' },
                    h('div', { class: 'wb-sh-setup-label' },
                        h('div', { class: 'wb-setrow-name', text: i18n('Background auxiliary model (shared)') }),
                        h('div', { class: 'wb-note', text: i18n('Shared by Memory Graph, Web Search and background helpers, following your main chat model when empty') })),
                    h('div', { class: 'wb-sh-setup-ctl wb-sh-aux-ctl' }, auxSelect, manageApiBtn)),
                h('details', {
                    class: 'wb-sh-aux-details',
                    open: (auxDetailsOpen || Boolean(auxPreset)) || null,
                    onToggle: (e) => { auxDetailsOpen = e.target.open; },
                },
                h('summary', { class: 'wb-sh-aux-summary' },
                    icon('chevronRight', { size: 13, className: 'wb-sh-aux-chev' }),
                    h('span', { text: i18n('Override preset if model refuses (optional)') })),
                h('div', { class: 'wb-sh-aux-body' }, auxPresetSelect)),
                h('div', { class: 'wb-sh-setup-row' },
                    h('div', { class: 'wb-sh-setup-label' },
                        h('div', { class: 'wb-setrow-name', text: i18n('Quick entry style') }),
                        h('div', { class: 'wb-note', text: i18n('Switch immediately without reload. Wand menu and shortcut always remain available') })),
                    h('div', { class: 'wb-sh-setup-ctl wb-sh-setup-seg' }, entrySeg))),
            h('div', { class: 'wb-sh-foot' },
                h('span', { class: 'wb-note', text: i18n('Need AI editing for presets, cards or world books, context breakdown, Q&A diagnostics, or full tuning? ') }),
                link(i18n('Switch to Advanced Edition'), () => {
                    app.setUiMode?.('advanced');
                })));
    }

    function topNavBar() {
        return h('div', { class: 'wb-sh-nav', dataset: { simpleNav: 'true' } },
            segmented(
                [
                    { value: 'simple', label: i18n('Out-of-the-box') },
                    { value: 'api', label: i18n('API Settings') },
                ],
                'simple',
                (v) => {
                    if (v === 'api') app.go('api');
                },
                { ariaLabel: i18n('Simple mode navigation'), className: 'wb-sh-nav-seg' },
            ));
    }

    const onPacksChanged = () => {
        if (el.isConnected) paint();
    };
    globalThis.addEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);

    function customPacksSection() {
        return renderCustomPackSection({
            ctx: globalThis.Luker?.getContext?.() || null,
            kind: 'bundle',
            showAllInBundle: true,
            registry: app.registry || null,
            toast: (msg, opts) => app.toast?.(msg, opts),
            onApplied: () => paint(),
            onChanged: () => paint(),
        });
    }

    function paint() {
        clear(el);
        put(
            el,
            topNavBar(),
            presetsSection(),
            customPacksSection(),
            featuresSection(),
            basicSetupSection(),
        );
    }

    return {
        el,
        show() {
            paint();
            void ensureChoices();
        },
        onSnapshot() {
            if (el.isConnected) paint();
        },
        onRegistryUpdate() {
            if (el.isConnected) {
                paint();
                void ensureChoices();
            }
        },
        onUiModeChange() {
            if (el.isConnected) paint();
        },
        destroy() {
            choicesVersion++;
            globalThis.removeEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);
        },
    };
}
