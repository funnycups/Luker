// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Extension settings page: every declaration registered with
// `registerSettings()` rendered by the shared Workbench renderer
// (lens-shared/settings-schema/workbench.js). One collapsible card per
// extension; `open({ page: 'plugins', settings: id })` expands and scrolls to it.

import { i18n } from '../i18n.js';
import { h, put, clear, scrollChildIntoView } from '../../../lens-shared/util.js';
import { readStatus, readState, resolveText } from '../../../lens-shared/settings-schema/core.js';
import { renderWorkbenchSettings } from '../../../lens-shared/settings-schema/workbench.js';
import { emptyState } from '../../../lens-shared/ui.js';
import { icon } from '../icons.js';
import { helpButton, simpleNavBar } from '../ui/components.js';

export function createPluginSettingsPage(app) {
    const el = h('div', { class: 'wb-page wb-plugin-settings' });
    const views = new Map();
    let openId = '';
    let lastSig = '';

    function destroyViews() {
        for (const view of views.values()) view.handle?.destroy?.();
        views.clear();
    }

    function openLink(link) {
        return app.open({ ws: link.workspace, ...(link.open || {}) });
    }

    function card(def) {
        const body = h('div', { class: 'wb-ps-body' });
        const status = h('span', { class: 'wb-ps-status', text: readStatus(def, readState(def)) });
        const details = h('details', {
            class: 'wb-ps-card',
            style: { '--tone': `var(--wb-t-${def.tone || 'other'})` },
            dataset: { settingsId: def.id },
            open: openId === def.id,
            onToggle: (event) => {
                if (event.target.open) mountBody();
            },
        },
        h('summary', { class: 'wb-ps-head' },
            h('span', { class: 'wb-ps-icon', 'aria-hidden': 'true' }, icon(def.icon || 'mark', { size: 15 })),
            h('span', { class: 'wb-ps-title', text: resolveText(def.title) }),
            status),
        body);

        function mountBody() {
            const view = views.get(def.id);
            if (view?.handle) return;
            const handle = renderWorkbenchSettings(def, body, {
                helpButton: (title, items) => helpButton(title, items),
                simpleOnly: false,
                openLink,
                toast: (msg, opts) => app.toast?.(msg, opts),
                showHeader: false,
            });
            if (!handle) {
                put(body, h('p', { class: 'wb-ps-error', text: i18n('These settings could not be shown.') }));
            }
            views.set(def.id, { handle, status, def });
        }

        views.set(def.id, { handle: null, status, def });
        if (openId === def.id) mountBody();
        return details;
    }

    function paint({ force = false } = {}) {
        const defs = app.settingsDefs?.() || [];
        const sig = defs.map(d => d.id).join('\0');
        if (!force && sig === lastSig && el.childElementCount) {
            for (const view of views.values()) {
                view.status.textContent = readStatus(view.def, readState(view.def));
                view.handle?.refresh?.();
            }
            return;
        }
        lastSig = sig;
        destroyViews();
        clear(el);
        const nav = simpleNavBar(app, 'plugins');
        put(el,
            nav,
            h('div', { class: 'wb-title-with-help' },
                h('h2', { class: 'wb-h2', text: i18n('Extension settings') }),
                helpButton(i18n('Extension settings'), () => [
                    i18n('Settings of extensions that registered with the Workbench. Changes are saved by each extension right away.'),
                    i18n('When the Workbench extension is disabled, each extension shows the same settings in its own drawer in the Extensions panel.'),
                ])),
            defs.length
                ? h('div', { class: 'wb-ps-list' }, defs.map(card))
                : emptyState('gear', i18n('No extension settings yet'), '', null, { renderIcon: icon }));
        if (openId) {
            const target = el.querySelector(`[data-settings-id="${CSS.escape(openId)}"]`);
            if (target) globalThis.requestAnimationFrame?.(() => scrollChildIntoView(el, target, { block: 'start' }));
        }
    }

    return {
        el,
        show(opts = {}) {
            if (opts?.settings) openId = String(opts.settings);
            paint({ force: Boolean(opts?.settings) });
        },
        hide() {},
        refresh: () => paint(),
        onRegistryUpdate: () => {
            if (el.isConnected) paint();
        },
        destroy: () => destroyViews(),
    };
}
