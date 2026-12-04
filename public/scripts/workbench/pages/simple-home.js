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
    nearestSimplePresetBundle,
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
import { getSessionFreshProbe } from '../model/simple-state.js';
import { classifyConnectionError } from '../model/connection-test.js';
import { createApiSettingsPage } from './api-settings.js';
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
const WIZARD_STEPS = 3;

function connResultPill(label, res) {
    if (!res) return null;
    if (res.running) return pillTag(i18nFormat('${0}: testing…', label), '');
    if (res.ok === true) return pillTag(i18nFormat('${0}: OK · ${1}s', label, (Math.max(0, Number(res.ms) || 0) / 1000).toFixed(1)), 'ok');
    if (res.ok === null) return pillTag(i18nFormat('${0}: ${1}', label, res.reason || ''), '');
    return pillTag(i18nFormat('${0}: failed · ${1}', label, res.reason || ''), 'bad');
}

export function createSimpleHomePage(app) {
    const el = h('div', { class: 'wb-page wb-simple-home' });
    let choices = null;
    let choicesVersion = 0;
    let auxDetailsOpen = false;
    let connTest = null;
    let connTestVersion = 0;
    let lastConnSig = '';
    let wizardOpen = false;
    let wizardStep = 0;
    let autoWizardChecked = false;
    const wizardPages = { main: null, aux: null };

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
        if (el.isConnected && !wizardOpen && choicesSignature(choices) !== prevSig) paint();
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

    function readMainConnection() {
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
        const sig = `${apiState.selectedProfileId || mainName}|${auxName}`;
        return { mainName, auxName, sig, unconfigured: !mainName && profiles.length === 0 };
    }

    function syncConnectionTestState() {
        const { sig } = readMainConnection();
        if (lastConnSig && sig !== lastConnSig) {
            connTest = null;
            connTestVersion++;
        }
        lastConnSig = sig;
    }

    async function runConnectionTest() {
        if (connTest?.running) return;
        const ver = ++connTestVersion;
        connTest = { running: true, main: { running: true }, aux: { running: true } };
        if (el.isConnected) paint();
        let result = null;
        try {
            result = await app.testSimpleConnections?.();
        } catch (err) {
            result = { main: { ok: false, ...classifyConnectionError(err) }, aux: null };
        }
        if (ver !== connTestVersion) return;
        connTest = { running: false, main: result?.main || null, aux: result?.aux || null };
        if (el.isConnected) paint();
    }

    function statusBar() {
        const { mainName, auxName, unconfigured } = readMainConnection();
        const missingMain = !unconfigured && !mainName;

        const leftNode = unconfigured
            ? h('div', { class: 'wb-sh-status-left is-warn' },
                h('span', { class: 'wb-sh-status-dot is-warn', 'aria-hidden': 'true' }),
                h('span', { class: 'wb-sh-status-warn-text', text: i18n('Main Chat API not configured yet') }),
                button(i18n('Configure API'), () => openWizard(0), {
                    iconName: 'plug',
                    small: true,
                    primary: true,
                }))
            : missingMain
                ? h('div', { class: 'wb-sh-status-left is-warn' },
                    h('span', { class: 'wb-sh-status-dot is-warn', 'aria-hidden': 'true' }),
                    h('span', { class: 'wb-sh-status-warn-text', text: i18n('No main chat connection selected') }),
                    button(i18n('Configure API'), () => app.go?.('api'), {
                        iconName: 'plug',
                        small: true,
                        ghost: true,
                    }))
                : h('div', { class: 'wb-sh-status-left' },
                    h('span', { class: 'wb-sh-status-dot is-ok', 'aria-hidden': 'true' }),
                    h('span', {
                        class: 'wb-sh-status-text',
                        text: `${i18nFormat('Main chat: ${0}', mainName)} · ${i18nFormat('Helper: ${0}', auxName || i18n('Follow main chat'))}`,
                    }));

        const testBtn = (unconfigured || missingMain)
            ? null
            : button(
                connTest?.running ? i18n('Testing…') : i18n('Test'),
                () => { void runConnectionTest(); },
                { iconName: 'plug', small: true, ghost: true, disabled: Boolean(connTest?.running), className: 'wb-sh-test-btn' },
            );
        if (testBtn) testBtn.dataset.shAction = 'test-connections';

        const results = connTest && !unconfigured && !missingMain
            ? h('div', { class: 'wb-sh-test-results', role: 'status', 'aria-live': 'polite' },
                connResultPill(i18n('Main chat'), connTest.running ? { running: true } : connTest.main),
                connResultPill(i18n('Helper'), connTest.running ? { running: true } : connTest.aux))
            : null;

        return h('div', { class: 'wb-sh-status-bar' },
            leftNode,
            testBtn ? h('div', { class: 'wb-sh-status-acts' }, testBtn) : null,
            results);
    }

    function cardBindingButton() {
        const binding = app.readCardBinding?.() || { avatar: '', name: '', bound: false };
        if (!binding.avatar) return null;
        const label = binding.bound ? i18n('Remembered for this card') : i18n('Remember for this card');
        const btn = button(label, () => {
            const ok = binding.bound ? app.unbindCurrentCard?.() : app.bindCurrentCard?.();
            if (ok) {
                app.toast(binding.bound
                    ? i18n('This card now follows the shared setup')
                    : i18nFormat('Setup remembered for "${0}"', binding.name || binding.avatar));
                app.reload?.();
            }
            paint();
        }, {
            iconName: binding.bound ? 'check' : 'card',
            small: true,
            ghost: !binding.bound,
            className: `wb-sh-card-bind ${binding.bound ? 'is-bound' : ''}`.trim(),
            title: binding.name ? i18nFormat('Character card: ${0}', binding.name) : '',
        });
        btn.dataset.shAction = 'card-binding';
        btn.setAttribute('aria-pressed', String(Boolean(binding.bound)));
        return btn;
    }

    function presetsSection() {
        const near = nearestSimplePresetBundle(getCtx());
        const activeId = near?.exact ? near.id : '';
        const nearId = near && !near.exact ? near.id : '';
        const health = app.setupHealth?.() || null;
        const liveCtx = getCtx();

        const cards = SIMPLE_PRESET_BUNDLES.map((bundle) => {
            const active = bundle.id === activeId;
            const isNear = bundle.id === nearId;
            const bundleHealth = health?.bundles?.[bundle.id];
            const disabledExt = Boolean(bundleHealth?.disabled);
            const broken = Boolean(bundleHealth && !bundleHealth.ok);
            const title = bundle.title();
            const badgeText = bundle.badge?.() || '';
            const tags = typeof bundle.tags === 'function' ? bundle.tags() : [];
            let badge = null;
            if (disabledExt) badge = pillTag(i18n('Extension disabled'), 'warn');
            else if (broken) badge = pillTag(i18n('Needs update'), 'warn');
            else if (active) badge = pillTag(i18n('Active now'), 'ok');
            else if (isNear) badge = pillTag(i18nFormat('${0} changed', near.changed), 'warn');
            else if (badgeText) badge = pillTag(badgeText, bundle.badgeTone === 'neutral' ? '' : bundle.badgeTone);
            return h('button', {
                type: 'button',
                class: `wb-sh-preset ${active ? 'is-active' : ''} ${isNear ? 'is-near' : ''} ${broken ? 'is-broken' : ''}`.replace(/\s+/g, ' ').trim(),
                style: { '--tone': `var(--wb-t-${bundle.tone || 'preset'})` },
                dataset: { preset: bundle.id, ...(isNear ? { changed: String(near.changed) } : {}), ...(broken ? { broken: 'true' } : {}) },
                'aria-pressed': String(active),
                'aria-disabled': broken ? 'true' : null,
                title: isNear ? i18nFormat('Custom setup · Based on "${0}" · ${1} changed', title, near.changed) : null,
                onClick: () => {
                    if (disabledExt) {
                        app.toast(i18n('One of the extensions required by this setup is currently disabled'), { error: true });
                        return;
                    }
                    if (broken) {
                        app.toast(i18nFormat('This setup needs an update before it can be applied (missing: ${0})', bundleHealth.missing.join(', ')), { error: true });
                        return;
                    }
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
                h('div', { class: 'wb-sh-preset-badges' }, badge)),
            h('p', { class: 'wb-sh-preset-desc', text: bundle.desc() }),
            tags.length
                ? h('div', { class: 'wb-sh-preset-tags' }, tags.slice(0, 2).map(t => h('span', { class: 'wb-sh-tag', text: t })))
                : null);
        });
        const brokenBundles = SIMPLE_PRESET_BUNDLES.filter(b => health?.bundles?.[b.id] && !health.bundles[b.id].ok);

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

        const comboPill = nearId
            ? pillTag(i18nFormat('Custom setup · Based on "${0}" · ${1} changed', SIMPLE_PRESET_BUNDLES.find(b => b.id === nearId)?.title() || '', near.changed), 'warn')
            : null;
        if (comboPill) comboPill.dataset.shCombo = 'true';

        return h('section', { class: 'wb-sh-sec' },
            h('div', { class: 'wb-sh-sec-head-row' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18n('Out-of-the-box presets') }),
                    helpButton(i18n('Out-of-the-box presets'), () => [
                        ...SIMPLE_PRESET_BUNDLES.map(b => ({ label: i18nFormat('${0}:', b.title()), text: b.desc() })),
                        { label: i18n('Custom setup:'), text: i18n('After you switch a feature by hand, the closest preset is outlined and marked with how many items differ from it.') },
                        { label: i18n('Remember for this card:'), text: i18n('Ties the current presets and feature levels to this character card. Switching to it later switches the setup automatically, and cards without a remembered setup use the shared one. Per-chat director overrides are never touched.') },
                        { label: i18n('One-click safe switch:'), text: i18n('Switching bundles never deletes your chat history, saved memory nodes, character cards, or API keys.') },
                        { label: i18n('Auto-backup protection:'), text: i18n('Your previous setup is backed up automatically before switching and can be restored anytime in Backups & History.') },
                        { label: i18n('Back to recommended setup:'), text: i18n('Use the button in Backups & History to return to "Long Story Memory" with the other features at clean defaults. It can be undone.') },
                        ...(brokenBundles.length
                            ? [{ label: i18n('Needs update:'), text: i18nFormat('Some settings these presets rely on were not found in this Luker version, so they cannot be applied right now to avoid a half-applied setup. Affected: ${0}. Missing: ${1}', brokenBundles.map(b => b.title()).join(', '), [...new Set(brokenBundles.flatMap(b => health.bundles[b.id].missing))].join(', ')) }]
                            : []),
                        { label: i18n('Share & import:'), text: i18n('Use Import preset or Export bundle to share setups as .json files with zero credentials leaked.') },
                    ]),
                    comboPill),
                h('div', { class: 'wb-sh-sec-acts' }, cardBindingButton(), importBtn, exportBtn)),
            h('div', { class: 'wb-sh-presets' }, cards),
            customNode);
    }

    function featuresSection() {
        const rawList = app.quickFeatures?.() || [];
        const ctrl = app.readSimpleControls?.() || { functionCalling: true };
        const modInfo = app.describeModuleSimplePresets?.() || {};
        const health = app.setupHealth?.() || null;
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
            const isSdManual = feat.id === 'sd' && info.tierId === 'manual-studio';
            const needsFnCall = (isSearch && isEnabled && !ctrl.functionCalling)
                || (isSdManual && !ctrl.functionCalling);
            const needsTavilyKey = isSearch && (info.tierId === 'pro-key' || info.presetId === 'pro-key') && !info.hasTavilyKey;

            const modHealth = health?.modules?.[feat.id];
            let tierControl = null;
            if (modHealth && !modHealth.ok) {
                const offApplyMap = {
                    memory: () => app.applyMemoryQuickTier?.('off'),
                    search_tools: () => app.applySearchSimplePreset?.('off'),
                    sd: () => app.applySdQuickTier?.('off'),
                    orch: () => app.applyOrchQuickTier?.('off'),
                };
                tierControl = h('div', { class: 'wb-sh-feat-seg-row', dataset: { broken: 'true' } },
                    pillTag(modHealth.disabled ? i18n('Extension disabled') : i18n('Needs update'), 'warn'),
                    isEnabled && typeof offApplyMap[feat.id] === 'function'
                        ? button(i18n('Off (Simple)'), () => {
                            app.backups?.ensureAutoBackup?.({ reason: i18n('Before switching preset bundle') });
                            offApplyMap[feat.id]();
                            paint();
                        }, { small: true, ghost: true })
                        : null,
                    helpButton(modHealth.disabled ? i18n('Extension disabled') : i18n('Needs update'), () => (modHealth.disabled
                        ? [
                            i18n('This built-in extension is currently disabled in Luker extension settings.'),
                            i18n('You can still adjust it in the Advanced Edition or the extension panel.'),
                        ]
                        : [
                            i18n('Some settings this feature relies on were not found in this Luker version (the extension may be off or was updated), so quick switching is paused to avoid a half-applied setup.'),
                            { label: i18n('Missing:'), text: modHealth.missing.join(', ') },
                            i18n('You can still adjust it in the Advanced Edition or the extension panel.'),
                        ])));
            } else if (feat.id === 'memory') {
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
                const memHealth = health?.modules?.memory;
                tierControl = h('div', { class: 'wb-sh-feat-seg-row' },
                    segmented(
                        listOrchQuickTiers(),
                        curVal,
                        (v) => {
                            if (v === 'director-memory' && memHealth && !memHealth.ok) {
                                app.toast(
                                    memHealth.disabled
                                        ? i18n('One of the extensions required by this setup is currently disabled')
                                        : i18nFormat('This setup needs an update before it can be applied (missing: ${0})', memHealth.missing.join(', ')),
                                    { error: true },
                                );
                                paint();
                                return;
                            }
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
                        h('span', {
                            text: isSdManual
                                ? i18n('Function Calling is off — Drawing Studio tools cannot be invoked by the AI yet')
                                : i18n('Function Calling is off — Web Search cannot be invoked by the AI yet'),
                        })),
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
                        { label: i18n('Setup wizard:'), text: i18n('Walks through connecting the main chat API, picking a background helper model, and choosing a starter preset.') },
                    ])),
                h('div', { class: 'wb-sh-sec-acts' }, (() => {
                    const btn = button(i18n('Setup wizard'), () => openWizard(0), { iconName: 'spark', small: true, ghost: true });
                    btn.dataset.shAction = 'open-wizard';
                    return btn;
                })())),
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

    function getWizardPage(kind) {
        if (!wizardPages[kind]) {
            wizardPages[kind] = createApiSettingsPage(app, { embed: kind });
            wizardPages[kind].setOnChange?.(() => {
                if (wizardOpen && el.isConnected) paintWizardFoot();
            });
        }
        return wizardPages[kind];
    }

    function openWizard(step = 0) {
        wizardOpen = true;
        wizardStep = Math.max(0, Math.min(WIZARD_STEPS - 1, step));
        paint();
    }

    function closeWizard({ done = true } = {}) {
        wizardOpen = false;
        wizardPages.main?.resetTransient?.();
        wizardPages.aux?.resetTransient?.();
        if (done) app.markWizardDone?.();
        paint();
    }

    let wizardFootHost = null;

    function paintWizardFoot() {
        if (!wizardFootHost) return;
        clear(wizardFootHost);
        const { unconfigured } = readMainConnection();
        const back = wizardStep > 0
            ? button(i18n('Back'), () => { wizardStep--; paint(); }, { small: true, ghost: true, iconName: 'arrowLeft' })
            : null;
        let next = null;
        if (wizardStep === 0) {
            next = button(unconfigured ? i18n('Skip for now') : i18n('Next'), () => { wizardStep = 1; paint(); }, { small: true, primary: !unconfigured, ghost: unconfigured });
        } else if (wizardStep === 1) {
            next = button(i18n('Next'), () => { wizardStep = 2; paint(); }, { small: true, primary: true });
        } else {
            next = button(i18n('Keep current setup'), () => {
                closeWizard();
                app.toast(i18n('Setup wizard finished — reopen it anytime from Basic setup'));
            }, { small: true, ghost: true });
        }
        if (next) next.dataset.wizardAction = 'next';
        put(wizardFootHost,
            h('button', {
                type: 'button',
                class: 'wb-link wb-sh-wiz-skip',
                dataset: { wizardAction: 'close' },
                onClick: () => closeWizard(),
            }, h('span', { text: i18n('Close wizard') })),
            h('div', { class: 'wb-sh-wiz-nav' }, back, next));
    }

    function wizardBody() {
        if (wizardStep === 0 || wizardStep === 1) {
            const page = getWizardPage(wizardStep === 0 ? 'main' : 'aux');
            page.show?.();
            return page.el;
        }
        const near = nearestSimplePresetBundle(getCtx());
        const health = app.setupHealth?.() || null;
        return h('div', { class: 'wb-sh-presets wb-sh-wiz-presets' }, SIMPLE_PRESET_BUNDLES.map((bundle) => {
            const active = near?.exact && near.id === bundle.id;
            const broken = Boolean(health?.bundles?.[bundle.id] && !health.bundles[bundle.id].ok);
            const recommended = bundle.id === 'long-story-memory';
            return h('button', {
                type: 'button',
                class: `wb-sh-preset ${active ? 'is-active' : ''} ${broken ? 'is-broken' : ''}`.replace(/\s+/g, ' ').trim(),
                style: { '--tone': `var(--wb-t-${bundle.tone || 'preset'})` },
                dataset: { wizardPreset: bundle.id },
                'aria-pressed': String(Boolean(active)),
                'aria-disabled': broken ? 'true' : null,
                onClick: () => {
                    if (broken) {
                        app.toast(i18n('This setup needs an update before it can be applied'), { error: true });
                        return;
                    }
                    const applied = app.applySimplePreset?.(bundle.id);
                    if (applied) {
                        setActiveCustomPackId(getCtx(), 'bundle', '');
                        closeWizard();
                        app.toast(i18nFormat('All set — applied preset "${0}"', applied.title()));
                    }
                },
            },
            h('div', { class: 'wb-sh-preset-head' },
                h('span', { class: 'wb-sh-preset-title', text: bundle.title() }),
                h('div', { class: 'wb-sh-preset-badges' },
                    broken ? pillTag(i18n('Needs update'), 'warn')
                        : active ? pillTag(i18n('Active now'), 'ok')
                            : recommended ? pillTag(i18n('Recommended'), 'ok') : null)),
            h('p', { class: 'wb-sh-preset-desc', text: bundle.desc() }));
        }));
    }

    function wizardPanel() {
        const titles = [
            i18n('Connect the main chat API'),
            i18n('Pick a background helper model'),
            i18n('Choose a starter preset'),
        ];
        const helpItems = [
            [
                i18n('The main chat API writes the story replies. Add a connection below (address, key, model) or pick one you already saved.'),
                i18n('Keys are stored in the server secrets vault and never shown again.'),
            ],
            [
                i18n('Memory Graph, Web Search, Orchestration and Q&A run on this model in the background. A fast, cheap model saves money.'),
                i18n('You can skip this step: the helper then follows the main chat model.'),
            ],
            [
                i18n('Pick the preset closest to how you play. You can switch anytime on the home page, and the previous setup is backed up first.'),
            ],
        ];
        wizardFootHost = h('div', { class: 'wb-sh-wiz-foot' });
        const steps = h('ol', { class: 'wb-sh-wiz-steps', 'aria-label': i18n('Setup wizard') },
            titles.map((t, i) => h('li', {
                class: `wb-sh-wiz-step ${i === wizardStep ? 'is-current' : ''} ${i < wizardStep ? 'is-done' : ''}`.replace(/\s+/g, ' ').trim(),
                'aria-current': i === wizardStep ? 'step' : null,
            },
            h('span', { class: 'wb-sh-wiz-num', 'aria-hidden': 'true', text: String(i + 1) }),
            h('span', { class: 'wb-sh-wiz-label', text: t }))));
        const panel = h('section', { class: 'wb-sh-sec wb-sh-wizard', dataset: { wizardStep: String(wizardStep) } },
            h('div', { class: 'wb-sh-sec-head-row' },
                h('div', { class: 'wb-title-with-help' },
                    h('h2', { class: 'wb-h2', text: i18nFormat('Setup wizard · ${0}', titles[wizardStep]) }),
                    helpButton(titles[wizardStep], () => helpItems[wizardStep]))),
            steps,
            h('div', { class: 'wb-sh-wiz-body' }, wizardBody()),
            wizardFootHost);
        paintWizardFoot();
        return panel;
    }

    function maybeAutoOpenWizard() {
        if (autoWizardChecked) return;
        autoWizardChecked = true;
        if (app.isWizardDone?.() !== false) return;
        const fresh = getSessionFreshProbe()?.fresh === true;
        if (fresh || readMainConnection().unconfigured) {
            wizardOpen = true;
            wizardStep = 0;
        }
    }

    const onPacksChanged = () => {
        if (el.isConnected && !wizardOpen) paint();
    };
    globalThis.addEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);

    function paint() {
        syncConnectionTestState();
        clear(el);
        if (wizardOpen) {
            put(el, simpleNavBar(app, 'simple'), wizardPanel());
            return;
        }
        wizardFootHost = null;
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
            maybeAutoOpenWizard();
            paint();
            void ensureChoices();
        },
        hide() {
            wizardPages.main?.resetTransient?.();
            wizardPages.aux?.resetTransient?.();
        },
        onSnapshot() {
            if (!el.isConnected) return;
            syncConnectionTestState();
            if (wizardOpen) {
                if (wizardStep === 0) wizardPages.main?.onSnapshot?.();
                else if (wizardStep === 1) wizardPages.aux?.onSnapshot?.();
                paintWizardFoot();
                return;
            }
            paint();
        },
        onRegistryUpdate() {
            if (!el.isConnected) return;
            syncConnectionTestState();
            if (wizardOpen) {
                // 向导内嵌的 API 页自己刷新，避免整页重绘打断正在填写的表单
                wizardPages.main?.onRegistryUpdate?.();
                wizardPages.aux?.onRegistryUpdate?.();
                paintWizardFoot();
            } else {
                paint();
            }
            void ensureChoices();
        },
        onEscape() {
            if (!wizardOpen) return false;
            const page = wizardStep === 0 ? wizardPages.main : (wizardStep === 1 ? wizardPages.aux : null);
            if (page?.onEscape?.()) return true;
            closeWizard({ done: false });
            return true;
        },
        onUiModeChange() {
            if (el.isConnected) paint();
        },
        destroy() {
            choicesVersion++;
            connTestVersion++;
            wizardPages.main?.destroy?.();
            wizardPages.aux?.destroy?.();
            globalThis.removeEventListener?.(PRESET_PACKS_CHANGED_EVENT, onPacksChanged);
        },
    };
}
