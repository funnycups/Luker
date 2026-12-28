// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Simple Home page: live setup status badge ("Custom configuration" when custom),
// actionable setup health checks, 6 one-click scenario bundles, and dynamic
// quick-tier controls discovered from registered extension declarations.

import { i18n, i18nFormat, listSeparator, translate } from '../i18n.js';
import { h, put, clear } from '../../../lens-shared/util.js';
import {
    describeQuickTiers,
    listQuickTierChoices,
    resolveText,
} from '../../../lens-shared/settings-schema/core.js';
import { icon } from '../icons.js';
import {
    button,
    dot,
    helpButton,
    pillTag,
    segmented,
} from '../ui/components.js';
import {
    CORE_MODULE_ID,
    detectQuickTierOf,
    getModule,
    listQuickModules,
    tierRequirements,
} from '../model/modules.js';
import {
    SIMPLE_PRESET_BUNDLES,
    checkSimpleSetupHealth,
} from '../simple-presets.js';

export function createSimpleHomePage(app) {
    const el = h('div', { class: 'wb-page wb-sh-home' });
    let busyKey = '';

    const liveCtx = () => app.source?.getContext?.() ?? globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

    async function runExclusive(fn) {
        if (typeof app.runExclusiveWrite === 'function') {
            return app.runExclusiveWrite(fn);
        }
        return { busy: false, value: await fn() };
    }

    async function handleToastUndo(historyId) {
        if (!historyId || busyKey || app.isWriteBusy?.()) return;
        busyKey = `undo:${historyId}`;
        if (el.isConnected) paint();
        try {
            const run = await runExclusive(() => app.history?.undo?.(historyId));
            if (run?.busy === true) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            if (run?.value === null) return;
            const skippedCount = Array.isArray(run?.value?.skipped)
                ? run.value.skipped.length
                : Number(run?.value?.skipped || 0);
            app.toast?.(skippedCount > 0
                ? i18nFormat('Undone · ${0} item(s) changed again later were kept', skippedCount)
                : i18n('Undone'));
            app.reload?.();
        } catch (err) {
            app.toast?.(i18nFormat('Could not undo: ${0}', err?.message || err), { error: true });
        } finally {
            busyKey = '';
            if (el.isConnected) paint();
        }
    }

    function undoToast(message, historyId) {
        app.toast?.(message, historyId
            ? {
                action: translate('Undo', 'wb_undo'),
                onAction: () => { void handleToastUndo(historyId); },
            }
            : undefined);
    }

    async function handleApplyBundle(bundle) {
        if (busyKey || app.isWriteBusy?.()) return;
        busyKey = `bundle:${bundle.id}`;
        paint();
        try {
            const res = await app.applySimplePreset?.(bundle.id);
            if (!res) return;
            undoToast(i18nFormat('Applied "${0}"', i18n(bundle.titleKey)), res.historyId);
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyKey = '';
            if (el.isConnected) paint();
        }
    }

    async function handleApplyModule(def, { tier = undefined, facets = null } = {}) {
        if (busyKey || app.isWriteBusy?.()) return;
        busyKey = `module:${def.id}`;
        paint();
        try {
            const res = await app.applyModuleTier?.(def.id, tier, facets);
            if (!res) return;
            const title = resolveText(def.quickTiers?.label || def.title);
            undoToast(i18nFormat('Updated "${0}"', title), res?.historyId);
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyKey = '';
            if (el.isConnected) paint();
        }
    }

    async function enableFunctionCallingFromHealth() {
        if (typeof app.setFunctionCalling !== 'function' || busyKey || app.isWriteBusy?.()) return;
        busyKey = 'fc';
        if (el.isConnected) paint();
        try {
            const run = await runExclusive(async () => {
                const ctx = liveCtx();
                const hasFcKey = Boolean(
                    ctx?.chatCompletionSettings
                    && typeof ctx.chatCompletionSettings === 'object'
                    && Object.hasOwn(ctx.chatCompletionSettings, 'function_calling'),
                );
                const prevFc = hasFcKey ? ctx.chatCompletionSettings.function_calling : undefined;
                const ok = app.setFunctionCalling(true);
                if (ok && typeof ctx?.saveSettings === 'function') {
                    try {
                        const outcome = await ctx.saveSettings();
                        if (outcome && typeof outcome === 'object' && outcome.ok === false && outcome.status !== 'deferred') {
                            throw new Error(String(outcome.error || outcome.message || outcome.status || i18n('Failed to save the settings')));
                        }
                    } catch (err) {
                        if (hasFcKey) {
                            if (typeof prevFc === 'boolean') {
                                app.setFunctionCalling(prevFc);
                            } else if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
                                ctx.chatCompletionSettings.function_calling = prevFc;
                            }
                        } else if (ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object') {
                            app.setFunctionCalling(false);
                            delete ctx.chatCompletionSettings.function_calling;
                        }
                        throw err;
                    }
                }
                return ok;
            });
            if (run?.busy === true) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            if (run?.value) {
                app.toast?.(i18n('Function calling enabled'));
            }
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyKey = '';
            if (el.isConnected) paint();
        }
    }

    async function handleModuleAlertAction(action, alertId = '') {
        if (busyKey || app.isWriteBusy?.()) return;
        busyKey = `alert:${alertId || action?.label || 'run'}`;
        if (el.isConnected) paint();
        try {
            const run = await runExclusive(() => action.run());
            if (run?.busy === true) {
                app.toast?.(i18n('Another change is in progress — please wait a moment'), { warn: true });
                return;
            }
            app.reload?.();
        } catch (err) {
            app.toast?.(String(err?.message || err), { error: true });
        } finally {
            busyKey = '';
            if (el.isConnected) paint();
        }
    }

    function isLocked() {
        return Boolean(busyKey || app.isWriteBusy?.());
    }

    function renderStatusStrip(health) {
        const locked = isLocked();
        const matchedBundle = SIMPLE_PRESET_BUNDLES.find(b => b.id === health.matchedBundleId) || null;
        const statusPill = matchedBundle
            ? pillTag(i18n(matchedBundle.titleKey), 'ok')
            : pillTag(i18n('Custom configuration'), 'warn');
        if (matchedBundle) {
            statusPill.dataset.matchedBundle = matchedBundle.id;
        } else {
            statusPill.dataset.customConfiguration = 'true';
        }

        const subText = matchedBundle
            ? i18n('Simple keeps everyday setups up front. Switching modes never changes your feature settings')
            : i18n('Fine-tuned settings preserved — switching modes never overwrites them');

        const advBtn = button(i18n('Switch to Advanced'), () => (
            Promise.resolve(app.setUiMode?.('advanced')).catch((err) => {
                app.toast?.(String(err?.message || err), { error: true });
            })
        ), { ghost: true, small: true, iconName: 'gear', className: 'wb-sh-switch-adv' });
        advBtn.dataset.action = 'switch-advanced';

        const healthItems = health.issues.map((issue) => {
            if (issue.action === 'enable-function-calling') {
                return h('div', {
                    class: `wb-sh-health-item is-${issue.tone}`,
                    dataset: { healthIssue: issue.id },
                },
                icon('alert', { size: 14 }),
                h('span', { class: 'wb-sh-health-text', text: issue.title }),
                button(i18n('Enable function calling'), () => enableFunctionCallingFromHealth(), {
                    small: true,
                    primary: true,
                    disabled: locked,
                }));
            }
            if (issue.action === 'open-api') {
                return h('button', {
                    type: 'button',
                    class: `wb-sh-health-pill is-${issue.tone}`,
                    dataset: { healthIssue: issue.id },
                    title: issue.detail,
                    onClick: () => app.go?.('api'),
                },
                icon(issue.tone === 'info' ? 'info' : 'alert', { size: 13 }),
                h('span', { text: issue.title }),
                h('span', { class: 'wb-sh-health-link', text: i18n('API & Presets') }));
            }
            return h('button', {
                type: 'button',
                class: `wb-sh-health-pill is-${issue.tone}`,
                dataset: { healthIssue: issue.id },
                title: issue.detail || issue.title,
                onClick: () => {
                    if (issue.moduleId) {
                        app.open?.({
                            page: 'plugins',
                            settings: issue.moduleId,
                            chrome: 'focused',
                            returnTo: { label: i18n('Back'), page: 'simple', chrome: 'full' },
                        });
                    }
                },
            },
            icon('alert', { size: 13 }),
            h('span', { text: issue.title }));
        });

        const packsBtn = typeof app.openPresetPackModal === 'function'
            ? (() => {
                const btn = button(i18n('Preset packs'), () => { void app.openPresetPackModal({ kind: 'bundle' }); }, { ghost: true, small: true, iconName: 'download' });
                btn.dataset.wbOpenPresetPacks = 'true';
                return btn;
            })()
            : null;

        return h('section', { class: 'wb-sh-status' },
            h('div', { class: 'wb-sh-status-top' },
                h('div', { class: 'wb-sh-status-main' },
                    h('div', { class: 'wb-sh-status-title-row' },
                        h('h2', { class: 'wb-h2', text: i18n('Quick Setup') }),
                        statusPill),
                    h('p', { class: 'wb-sub', text: subText })),
                h('div', { class: 'wb-header-actions' }, advBtn, packsBtn)),
            healthItems.length > 0
                ? h('div', { class: 'wb-sh-health' }, healthItems)
                : null);
    }

    function renderBundlesSection(matchedBundleId) {
        const cards = SIMPLE_PRESET_BUNDLES.map((bundle) => {
            const isActive = matchedBundleId === bundle.id;
            const isBusy = busyKey === `bundle:${bundle.id}`;
            const title = i18n(bundle.titleKey);
            const applyBtn = button(
                isActive ? i18n('Active') : (isBusy ? i18n('Applying…') : i18n('Apply')),
                () => handleApplyBundle(bundle),
                {
                    primary: !isActive,
                    ghost: isActive,
                    small: true,
                    disabled: isActive || isLocked(),
                    className: 'wb-sh-apply-btn',
                },
            );
            applyBtn.dataset.applyBundle = bundle.id;

            return h('article', {
                class: `wb-sh-bundle-card ${isActive ? 'is-active' : ''}`.trim(),
                style: { '--tone': `var(--wb-t-${bundle.tone || 'other'})` },
                dataset: { bundleId: bundle.id },
            },
            h('div', { class: 'wb-sh-bundle-head' },
                h('div', { class: 'wb-sh-bundle-title-wrap' },
                    dot(bundle.tone || 'other'),
                    h('h4', { class: 'wb-sh-bundle-title', text: title })),
                h('div', { class: 'wb-sh-bundle-badges' },
                    bundle.recommended ? pillTag(i18n('Recommended'), 'ok') : null,
                    isActive ? pillTag(i18n('Active'), 'ok') : null)),
            h('p', { class: 'wb-sh-bundle-desc', text: i18n(bundle.descriptionKey) }),
            h('div', { class: 'wb-sh-bundle-tags' },
                bundle.tagKeys.map(key => h('span', { class: 'wb-sh-tag', text: i18n(key) }))),
            h('div', { class: 'wb-sh-bundle-foot' }, applyBtn));
        });

        return h('section', { class: 'wb-sh-sec', dataset: { simpleSection: 'bundles' } },
            h('div', { class: 'wb-title-with-help' },
                h('h3', { class: 'wb-h3', text: i18n('Scenario setups') }),
                helpButton(i18n('Scenario setups'), () => [
                    i18n('Apply one of the ready-made scenarios with one click, or adjust individual features below.'),
                    i18n('Your previous settings are recorded in Change history and can be undone anytime.'),
                ])),
            h('div', { class: 'wb-sh-bundle-grid' }, cards));
    }

    function renderFeaturesSection() {
        const ctx = liveCtx();
        const reg = app.registry;
        const quickDefs = app.quickModules?.() || listQuickModules(reg);

        const head = h('div', { class: 'wb-title-with-help' },
            h('h3', { class: 'wb-h3', text: i18n('Feature quick controls') }),
            helpButton(i18n('Feature quick controls'), () => [
                i18n('Each control adjusts only its own feature tier or option and can be undone anytime.'),
            ]));

        if (!quickDefs.length) {
            return h('section', { class: 'wb-sh-sec', dataset: { simpleSection: 'features' } },
                head,
                h('p', { class: 'wb-note', text: i18n('No quick controls available') }));
        }

        const locked = isLocked();
        const cards = quickDefs.map((def) => {
            const qt = def.quickTiers;
            const title = resolveText(qt.label || def.title);
            const info = describeQuickTiers(def);
            const formatMissingLabel = (id) => {
                if (id === CORE_MODULE_ID) return i18n('Function calling');
                const mod = getModule(id, reg);
                return resolveText(mod?.quickTiers?.label || mod?.title) || id;
            };
            const tierChoices = listQuickTierChoices(def).map((choice) => {
                const req = tierRequirements(def.id, choice.value, ctx, reg);
                if (req.ok) return { ...choice, disabled: Boolean(choice.disabled || locked) };
                const missingNames = req.missing.map(formatMissingLabel).join(listSeparator());
                return {
                    ...choice,
                    disabled: true,
                    title: req.disabled
                        ? i18nFormat('Extension "${0}" is disabled', missingNames || title || def.id)
                        : i18nFormat('Required feature missing or disabled: ${0}', missingNames || title || def.id),
                };
            });

            const statusBadge = pillTag(info.statusText || i18n('Custom'), info.enabled ? 'ok' : '');
            statusBadge.dataset.moduleStatus = def.id;

            const facetRows = (qt.facets || []).map((facet) => {
                const facetLabel = resolveText(facet.label || facet.id);
                const activeFacet = detectQuickTierOf(def, facet.id);
                const opts = (facet.options || [])
                    .filter(o => !o.hidden)
                    .map(o => ({ value: o.id, label: resolveText(o.label || o.id), disabled: locked }));
                return h('div', { class: 'wb-sh-facet-row', dataset: { facetId: facet.id } },
                    h('span', { class: 'wb-sh-facet-label', text: facetLabel }),
                    segmented(opts, activeFacet, (nextOpt) => handleApplyModule(def, { facets: { [facet.id]: nextOpt } }), { ariaLabel: facetLabel, className: 'wb-sh-facet-seg' }));
            });

            const alerts = (app.moduleAlerts?.(def.id) || []).map(alert => h('div', {
                class: `wb-sh-alert is-${alert.tone || 'warn'}`,
                dataset: { moduleAlert: alert.id },
            },
            icon('alert', { size: 13 }),
            h('span', { class: 'wb-sh-alert-text', text: alert.text }),
            alert.action
                ? button(alert.action.label, () => handleModuleAlertAction(alert.action, alert.id), { small: true, ghost: true, disabled: locked })
                : null));

            const detailsBtn = button(i18n('Open detailed settings'), () => {
                app.open?.({
                    page: 'plugins',
                    settings: def.id,
                    chrome: 'focused',
                    returnTo: { label: i18n('Back'), page: 'simple', chrome: 'full' },
                });
            }, { small: true, ghost: true, iconName: 'gear' });
            detailsBtn.dataset.openModuleSettings = def.id;

            const wsBtn = def.workspace
                ? button(resolveText(qt.openLabel || def.title), () => {
                    app.open?.({
                        ws: def.workspace,
                        chrome: 'focused',
                        returnTo: { label: i18n('Back'), page: 'simple', chrome: 'full' },
                    });
                }, { small: true, ghost: true, iconName: 'lens' })
                : null;
            if (wsBtn) wsBtn.dataset.openModuleWorkspace = def.workspace;

            return h('article', {
                class: 'wb-sh-feat-card',
                style: { '--tone': `var(--wb-t-${def.tone || 'other'})` },
                dataset: { moduleId: def.id },
            },
            h('div', { class: 'wb-sh-feat-head' },
                h('div', { class: 'wb-sh-feat-title-wrap' },
                    h('span', { class: 'wb-sh-feat-icon', 'aria-hidden': 'true' }, icon(def.icon || 'mark', { size: 15 })),
                    h('span', { class: 'wb-sh-feat-title', text: title }),
                    qt.help ? helpButton(title, () => [resolveText(qt.help)]) : null),
                statusBadge),
            segmented(tierChoices, info.hidden ? '' : info.tierId, (nextTier) => handleApplyModule(def, { tier: nextTier }), { ariaLabel: title, className: 'wb-sh-tier-seg' }),
            facetRows.length > 0 ? h('div', { class: 'wb-sh-facets' }, facetRows) : null,
            alerts.length > 0 ? h('div', { class: 'wb-sh-alerts' }, alerts) : null,
            h('div', { class: 'wb-sh-feat-foot' }, wsBtn, detailsBtn));
        });

        return h('section', { class: 'wb-sh-sec', dataset: { simpleSection: 'features' } },
            head,
            h('div', { class: 'wb-sh-feat-list' }, cards));
    }

    function paint() {
        const health = checkSimpleSetupHealth(liveCtx(), app.registry);
        clear(el);
        put(
            el,
            renderStatusStrip(health),
            renderBundlesSection(health.matchedBundleId),
            renderFeaturesSection(),
        );
    }

    const unsubWriteBusy = app.subscribeWriteBusy?.(() => {
        if (el.isConnected) paint();
    }) || (() => {});

    return {
        el,
        show: paint,
        onSnapshot: () => { if (el.isConnected && app.isOpen?.() !== false) paint(); },
        onRegistryUpdate: () => { if (el.isConnected && app.isOpen?.() !== false) paint(); },
        onUiModeChange: () => { if (el.isConnected && app.isOpen?.() !== false) paint(); },
        destroy() {
            unsubWriteBusy();
        },
    };
}
