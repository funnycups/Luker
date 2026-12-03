// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 奶人版工作台首页（Simple Home）：
//   1. 顶部 4 页签导航 + 紧凑连接状态与一键备份条
//   2. 开箱预制方案（6 套正交互斥 3×2 紧凑网格 + 顶栏导入/导出按钮 + 按需展示自定义预设）
//   3. 常用功能模块（2×2 紧凑快控卡片网格，支持原地档位快切与专注态直达）
//   4. 基础配置（后台辅助模型、拒答覆写折叠、入口样式三选一，零冗余说明小字，背景说明收进 `?` 弹窗）

import { i18n, i18nFormat } from '../i18n.js';
import { h, put, clear } from '../../lens-shared/util.js';
import { icon } from '../icons.js';
import {
    button,
    helpButton,
    link,
    pillTag,
    select,
    segmented,
    simpleNavBar,
} from '../ui/components.js';
import {
    SIMPLE_PRESET_BUNDLES,
    listMemoryQuickTiers,
    listOrchQuickTiers,
    listSdQuickTiers,
    listSearchSimplePresets,
} from '../simple-presets.js';
import {
    openExportPresetModal,
    openImportPresetModal,
    renderCustomPackSection,
} from '../../lens-shared/preset-pack-modal.js';
import {
    PRESET_PACKS_CHANGED_EVENT,
    listCustomPresetPacks,
    setActiveCustomPackId,
} from '../../lib/preset-pack.js';

const FEATURE_META = {
    memory: {
        title: () => i18n('Memory Graph'),
        iconName: 'memory',
        tone: 'memory',
        wsId: 'memory',
        openLabel: () => i18n('Graph & tune'),
    },
    search_tools: {
        title: () => i18n('Web Search'),
        iconName: 'globe',
        tone: 'other',
        wsId: '',
        openLabel: null,
    },
    sd: {
        title: () => i18n('Drawing Studio'),
        iconName: 'image',
        tone: 'sd',
        wsId: 'sd',
        openLabel: () => i18n('Open Studio'),
    },
    orch: {
        title: () => i18n('Orchestration Boost'),
        iconName: 'orch',
        tone: 'orch',
        wsId: 'orch',
        openLabel: () => i18n('Plot notes'),
    },
};

const FEATURE_ORDER = ['memory', 'search_tools', 'sd', 'orch'];

export function createSimpleHomePage(app) {
    const el = h('div', { class: 'wb-page wb-simple-home' });
    let choices = null;
    let choicesVersion = 0;
    let auxDetailsOpen = false;

    const getCtx = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    function choicesSignature(data) {
        if (!data) return '';
        return JSON.stringify([
            data.connections || [],
            data.presets || [],
            data.currentConnection || '',
            data.auxiliary?.connection || '',
            data.auxiliary?.preset || '',
        ]);
    }

    async function ensureChoices() {
        const ver = ++choicesVersion;
        const prevSig = choicesSignature(choices);
        try {
            const loaded = await app.source?.listAiChoices?.();
            if (ver !== choicesVersion) return;
            choices = loaded || { connections: [], presets: [], currentConnection: '', auxiliary: { connection: '', preset: '' } };
            if (String(choices?.auxiliary?.preset || '').trim()) {
                auxDetailsOpen = true;
            }
        } catch {
            if (ver !== choicesVersion) return;
            if (!choices) {
                choices = { connections: [], presets: [], currentConnection: '', auxiliary: { connection: '', preset: '' } };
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
                keepOpen: true,
                onReturn: () => {
                    void app.open({ page: 'simple', chrome: 'full' });
                },
            },
        });
    }

    function statusBar() {
        const apiState = app.getApiConnectionsState?.() || {
            profiles: [],
            selectedProfileId: '',
            auxiliaryProfile: '',
        };
        const profiles = Array.isArray(apiState.profiles) ? apiState.profiles : [];
        const mainProf = profiles.find(p => p && (p.isMain || (apiState.selectedProfileId && p.id === apiState.selectedProfileId)));
        const snapConn = String(app.snapshot?.()?.connection || choices?.currentConnection || '').trim();
        const mainName = String(mainProf?.name || snapConn || '').trim();
        const ctrl = app.readSimpleControls?.() || {};
        const auxName = String(apiState.auxiliaryProfile || ctrl.auxiliaryProfile || choices?.auxiliary?.connection || '').trim();
        const unconfigured = !mainName && profiles.length === 0;

        const leftNode = unconfigured
            ? h('div', { class: 'wb-sh-status-left is-warn' },
                h('span', { class: 'wb-sh-status-dot is-warn', 'aria-hidden': 'true' }),
                h('span', { class: 'wb-sh-status-warn-text', text: i18n('Main Chat API not configured yet') }),
                button(i18n('Configure API'), () => app.go('api'), {
                    iconName: 'plug',
                    small: true,
                    primary: true,
                }))
            : h('div', { class: 'wb-sh-status-left' },
                h('span', { class: 'wb-sh-status-dot is-ok', 'aria-hidden': 'true' }),
                h('span', {
                    class: 'wb-sh-status-text',
                    text: `${i18nFormat('Main chat: ${0}', mainName)} · ${i18nFormat('Helper: ${0}', auxName || i18n('Follow main chat'))}`,
                }));

        const backupBtn = button(
            i18n('Backup setup'),
            () => {
                try {
                    app.backups?.createManual?.();
                    app.toast?.(i18n('Setup backed up — restore anytime in Backups & History'));
                } catch (err) {
                    app.toast?.(String(err?.message || err), { error: true });
                }
            },
            { iconName: 'history', small: true },
        );
        backupBtn.dataset.shAction = 'quick-backup';

        const askBtn = button(
            i18n('Ask AI'),
            () => app.go('ask'),
            { iconName: 'ask', small: true, ghost: true },
        );
        askBtn.dataset.shAction = 'go-ask';

        return h('div', { class: 'wb-sh-status-bar' },
            leftNode,
            h('div', { class: 'wb-sh-status-acts' }, backupBtn, askBtn));
    }

    function presetsSection() {
        const activeId = app.matchSimplePreset?.() || '';
        const liveCtx = getCtx();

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
                        setActiveCustomPackId(getCtx(), 'bundle', '');
                        app.toast(i18nFormat('Applied preset "${0}"', applied.title()));
                        paint();
                    }
                },
            },
            h('div', { class: 'wb-sh-preset-head' },
                h('span', { class: 'wb-sh-preset-title', text: title }),
                h('div', { class: 'wb-sh-preset-badges' },
                    active
                        ? pillTag(i18n('Active now'), 'ok')
                        : (badgeText ? pillTag(badgeText, bundle.badgeTone === 'neutral' ? '' : bundle.badgeTone) : null))),
            h('p', { class: 'wb-sh-preset-desc', text: bundle.desc() }),
            tags.length
                ? h('div', { class: 'wb-sh-preset-tags' }, tags.slice(0, 2).map(t => h('span', { class: 'wb-sh-tag', text: t })))
                : null);
        });

        const ensureBeforeCustomPackApply = () => {
            app.backups?.ensureAutoBackup?.({ reason: i18n('Before applying custom preset pack') });
        };

        const importBtn = button(
            i18n('Import preset'),
            () => {
                openImportPresetModal({
                    ctx: getCtx(),
                    expectedKind: 'bundle',
                    registry: app.registry || null,
                    toast: (msg, opts) => app.toast?.(msg, opts),
                    onSaved: () => { if (el.isConnected) paint(); },
                    onBeforeApply: ensureBeforeCustomPackApply,
                    onApplied: () => {
                        app.reload?.();
                        if (el.isConnected) paint();
                    },
                });
            },
            { iconName: 'upload', small: true, ghost: true },
        );
        importBtn.dataset.shAction = 'import-preset';

        const exportBtn = button(
            i18n('Export bundle'),
            () => openExportPresetModal({
                ctx: getCtx(),
                kind: 'bundle',
                toast: (msg, opts) => app.toast?.(msg, opts),
            }),
            { iconName: 'download', small: true, ghost: true },
        );
        exportBtn.dataset.shAction = 'export-preset';

        const customPacks = listCustomPresetPacks(liveCtx, null);
        let customNode = null;
        if (customPacks.length > 0) {
            customNode = renderCustomPackSection({
                ctx: liveCtx,
                kind: 'bundle',
                showAllInBundle: true,
                registry: app.registry || null,
                toast: (msg, opts) => app.toast?.(msg, opts),
                onBeforeApply: ensureBeforeCustomPackApply,
                onApplied: () => {
                    app.reload?.();
                    if (el.isConnected) paint();
                },
                onChanged: () => { if (el.isConnected) paint(); },
            });
        }

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head-row' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Out-of-the-box presets') }),
                    helpButton(i18n('Out-of-the-box presets'), () => [
                        { label: i18n('One-click safe switch:'), text: i18n('Switching bundles never deletes your chat history, saved memory nodes, character cards, or API keys.') },
                        { label: i18n('Auto-backup protection:'), text: i18n('Your previous setup is backed up automatically before switching and can be restored anytime in Backups & History.') },
                        { label: i18n('Share & import:'), text: i18n('Use Import preset or Export bundle to share setups as .json files with zero credentials leaked.') },
                    ])),
                h('div', { class: 'wb-sh-sec-acts' }, importBtn, exportBtn)),
            h('div', { class: 'wb-sh-presets' }, cards),
            customNode);
    }

    function featuresSection() {
        const rawList = app.quickFeatures?.() || [];
        const ctrl = app.readSimpleControls?.() || { functionCalling: true };
        const modInfo = app.describeModuleSimplePresets?.() || {};
        const byId = new Map(rawList.map(item => [item.id, item]));
        const ordered = rawList.length
            ? FEATURE_ORDER.map(id => byId.get(id)).filter(Boolean)
            : FEATURE_ORDER.map(id => ({ id, enabled: Boolean(modInfo[id]?.enabled) }));

        const cards = ordered.map((feat) => {
            const meta = FEATURE_META[feat.id] || {
                title: () => feat.label || feat.id,
                iconName: 'mark',
                tone: feat.tone || 'other',
                wsId: feat.wsId || '',
                openLabel: null,
            };
            const titleText = meta.title();
            const info = modInfo[feat.id] || {
                enabled: Boolean(feat.enabled),
                presetId: feat.enabled ? 'active' : 'off',
                tierId: feat.enabled ? 'custom' : 'off',
                statusText: feat.enabled ? i18n('Active now') : i18n('Not enabled'),
            };
            const isEnabled = Boolean(info.enabled ?? feat.enabled);
            const isSearch = feat.id === 'search_tools';
            const needsFnCall = isSearch && isEnabled && !ctrl.functionCalling;
            const needsTavilyKey = isSearch && (info.tierId === 'pro-key' || info.presetId === 'pro-key') && !info.hasTavilyKey;

            let tierControl = null;
            if (feat.id === 'memory') {
                const curVal = (info.tierId === 'custom' || info.tierId === 'managed') ? '' : (info.tierId || 'off');
                tierControl = h('div', { class: 'wb-sh-feat-seg-row' },
                    segmented(
                        listMemoryQuickTiers(),
                        curVal,
                        (v) => {
                            app.backups?.ensureAutoBackup?.({ reason: i18n('Before changing Memory Graph tier') });
                            app.applyMemoryQuickTier?.(v);
                            paint();
                        },
                        { ariaLabel: titleText, className: 'is-sm wb-sh-tier-seg' },
                    ),
                    info.tierId === 'managed'
                        ? pillTag(i18n('Managed by Orchestration'), 'warn')
                        : null);
            } else if (feat.id === 'search_tools') {
                const curVal = (info.tierId === 'custom' || info.presetId === 'custom') ? '' : (info.tierId || info.presetId || 'off');
                tierControl = h('div', { class: 'wb-sh-feat-seg-row' },
                    segmented(
                        listSearchSimplePresets(),
                        curVal,
                        (v) => {
                            app.backups?.ensureAutoBackup?.({ reason: i18n('Before changing Web Search mode') });
                            app.applySearchSimplePreset?.(v);
                            paint();
                        },
                        { ariaLabel: titleText, className: 'is-sm wb-sh-tier-seg' },
                    ));
            } else if (feat.id === 'sd') {
                tierControl = h('div', { class: 'wb-sh-feat-seg-row' },
                    segmented(
                        listSdQuickTiers(),
                        info.tierId || 'off',
                        (v) => {
                            app.backups?.ensureAutoBackup?.({ reason: i18n('Before changing Drawing Studio mode') });
                            app.applySdQuickTier?.(v);
                            paint();
                        },
                        { ariaLabel: titleText, className: 'is-sm wb-sh-tier-seg' },
                    ));
            } else if (feat.id === 'orch') {
                const curVal = info.tierId === 'custom' ? '' : (info.tierId || 'off');
                tierControl = h('div', { class: 'wb-sh-feat-seg-row' },
                    segmented(
                        listOrchQuickTiers(),
                        curVal,
                        (v) => {
                            app.backups?.ensureAutoBackup?.({ reason: i18n('Before changing Orchestration mode') });
                            app.applyOrchQuickTier?.(v);
                            paint();
                        },
                        { ariaLabel: titleText, className: 'is-sm wb-sh-tier-seg' },
                    ));
            }

            const openBtn = meta.wsId && meta.openLabel
                ? button(meta.openLabel(), () => openFocusedFeature(meta.wsId), {
                    small: true,
                    ghost: true,
                    className: 'wb-sh-open-btn',
                })
                : null;

            return h('div', {
                class: `wb-sh-feat ${isEnabled ? 'is-on' : ''} ${needsFnCall ? 'is-alert' : ''}`.trim(),
                style: { '--tone': `var(--wb-t-${meta.tone})` },
                dataset: { feature: feat.id },
            },
            h('div', { class: 'wb-sh-feat-top' },
                h('span', { class: 'wb-sh-feat-icon', 'aria-hidden': 'true' }, icon(meta.iconName, { size: 16 })),
                h('div', { class: 'wb-sh-feat-title' },
                    h('span', { class: 'wb-sh-feat-name', text: titleText }),
                    pillTag(info.statusText, isEnabled ? 'ok' : '')),
                openBtn),
            tierControl,
            needsFnCall
                ? h('div', { class: 'wb-sh-alert', role: 'alert' },
                    h('span', { class: 'wb-sh-alert-text' },
                        icon('alert', { size: 13 }),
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
                        icon('alert', { size: 13 }),
                        h('span', { text: i18n('Tavily search API key is not configured yet') })),
                    button(i18n('Configure Search API Key'), () => {
                        app.openSearchKeySettings?.();
                    }, { small: true }))
                : null);
        });

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head-row' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Quick features') }),
                    helpButton(i18n('Quick features'), () => [
                        { label: i18n('Memory Graph:'), text: i18n('Summarizes characters and plot events in the background every few turns so long stories stay coherent. Light cost.') },
                        { label: i18n('Web Search:'), text: i18n('Lets the AI look up real-world facts on demand. Free search works out of the box with Function Calling enabled.') },
                        { label: i18n('Drawing Studio:'), text: i18n('Generates scene illustrations manually on demand or automatically alongside story replies.') },
                        { label: i18n('Orchestration Boost:'), text: i18n('Dispatches background scouts and directors before replying. Higher Token usage — pair with a fast budget Background Helper API.') },
                    ]))),
            h('div', { class: 'wb-sh-feats' }, cards));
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
            async (v) => {
                try {
                    if (typeof app.setAuxiliaryApiConfig === 'function') {
                        const res = await app.setAuxiliaryApiConfig({ profileName: v });
                        if (res && res.ok === false) {
                            app.toast(res.error || i18n('Operation failed'), { error: true });
                            if (el.isConnected) paint();
                            return;
                        }
                    } else {
                        app.setAuxiliaryAi?.({ profile: v });
                    }
                    if (choices) {
                        choices.auxiliary = { ...(choices.auxiliary || {}), connection: v };
                    }
                    app.toast(i18n('Auxiliary model updated'));
                } catch (err) {
                    app.toast(String(err?.message || err), { error: true });
                }
                if (el.isConnected) paint();
            },
            { ariaLabel: i18n('Background auxiliary model (shared)'), follow: true },
        );

        const auxPresetSelect = select(
            [
                { value: '', label: i18n('Built-in clean tool template (zero setup)') },
                ...presetNames.map(name => ({ value: name, label: name })),
            ],
            auxPreset,
            async (v) => {
                try {
                    if (typeof app.setAuxiliaryApiConfig === 'function') {
                        const res = await app.setAuxiliaryApiConfig({ presetName: v });
                        if (res && res.ok === false) {
                            app.toast(res.error || i18n('Operation failed'), { error: true });
                            if (el.isConnected) paint();
                            return;
                        }
                    } else {
                        app.setAuxiliaryAi?.({ preset: v });
                    }
                    if (choices) {
                        choices.auxiliary = { ...(choices.auxiliary || {}), preset: v };
                    }
                    app.toast(i18n('Auxiliary preset updated'));
                } catch (err) {
                    app.toast(String(err?.message || err), { error: true });
                }
                if (el.isConnected) paint();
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
            { ariaLabel: i18n('Quick entry style'), className: 'is-sm' },
        );

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head-row' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Basic setup (set once)') }),
                    helpButton(i18n('Basic setup (set once)'), () => [
                        { label: i18n('Background auxiliary model:'), text: i18n('Shared by Memory Graph, Web Search, Orchestration scouts, and Q&A. Picking a fast, cheap model (such as Flash or Mini) saves money and keeps chat snappy.') },
                        { label: i18n('Override preset:'), text: i18n('Defaults to a clean built-in tool template. Only select a custom preset if your relay model refuses background tool tasks.') },
                        { label: i18n('Quick entry style:'), text: i18n('Switches immediately without reload. The wand menu and Alt+W shortcut always remain available.') },
                    ]))),
            h('div', { class: 'wb-sh-setup' },
                h('div', { class: 'wb-sh-setup-row wb-sh-setup-row-aux' },
                    h('div', { class: 'wb-setrow-name', text: i18n('Background auxiliary model (shared)') }),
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
                    h('div', { class: 'wb-setrow-name', text: i18n('Quick entry style') }),
                    h('div', { class: 'wb-sh-setup-ctl wb-sh-setup-seg' }, entrySeg))),
            h('div', { class: 'wb-sh-foot' },
                link(i18n('Switch to Advanced Edition'), () => {
                    app.setUiMode?.('advanced');
                })));
    }

    const onPacksChanged = () => {
        if (el.isConnected) paint();
    };
    globalThis.addEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);

    function paint() {
        clear(el);
        put(
            el,
            simpleNavBar(app, 'simple'),
            statusBar(),
            presetsSection(),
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
