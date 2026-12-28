// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestra Lens 入口：
//   - 向工作台注册 `orch` 工作区、AskProvider、SuggestRuleProvider
//   - 全部挂载 `isEnabled` 与 `advancedOnly: true`，在奶人版未启用编排时完全隐身零占位
//   - 将编排器 RunStore 挂载到共享运行面板 Dock（魔杖菜单入口已交由 run-panel 中立按需注册）

import { getRuntimePresetScope } from '../character-overrides.js';
import { getSettings } from '../main.js';
import { getActivePreset } from '../preset-library.js';
import runStore from '../run-state/store.js';
import { getLatestOrchestrationEntry } from '../snapshot-cache.js';
import { i18n } from './i18n.js';
import { buildFlow } from './model/profile.js';
import { buildRunView } from './model/run.js';
import { buildDiagnoseDraft } from './model/diagnose.js';
import { createOrchAskProvider, createOrchSuggestRuleProvider } from './providers.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { openWorkspaceInPopup } from '../../../lens-shared/workspace-popup.js';

const getContext = () => Luker.getContext();

let unregisters = [];

export async function openRunDock(ctx = getContext()) {
    if (typeof ctx?.runPanel?.openRunDock === 'function') {
        await ctx.runPanel.openRunDock();
        return;
    }
    const wb = getWorkbenchApi(ctx);
    if (typeof wb?.open === 'function') {
        await wb.open({ ws: 'orch', subview: 'run' });
        return;
    }
    openWorkspaceInPopup(createOrchWorkspace({ isEnabled: () => true, advancedOnly: false }), {
        opts: { subview: 'run' },
        title: i18n('Orchestration'),
    });
}

/**
 * The Orchestration workspace (run inspector, presets, notes, settings).
 * Registered with the Workbench when available; opened in a standalone
 * overlay from the native settings drawer otherwise.
 * @param {{ isEnabled?: () => boolean, advancedOnly?: boolean }} [visibilityGate]
 */
export function createOrchWorkspace(visibilityGate = { isEnabled: () => Boolean(getSettings()?.enabled), advancedOnly: true }) {
    return {
        id: 'orch',
        get title() { return i18n('Orchestration'); },
        icon: 'orch',
        order: 20,
        tone: 'orch',
        flush: true,
        ...visibilityGate,
        mount(container, { app: hostApp, opts } = {}) {
            let instance = null;
            let pendingOpts = opts || null;
            let destroyed = false;
            const mounting = Promise.all([
                getContext()?.eventSource?.emit?.('luker.orchestrator.prepare-tools'),
                import('./app.js'),
                import('./source-luker.js'),
            ]).then(([, { mountOrchestraLens }, { createLukerSource }]) => {
                if (destroyed) return;
                instance = mountOrchestraLens({
                    source: createLukerSource({
                        onError: (msg) => hostApp?.toast?.(msg, { error: true }),
                    }),
                    container,
                    hostApp,
                    opts: pendingOpts,
                    embedded: true,
                });
            }).catch((err) => {
                console.error('[orchestrator/lens] failed to mount workspace', err);
                hostApp?.toast?.(String(err?.message || err), { error: true });
            });
            return {
                show(showOpts) {
                    if (instance) instance.show(showOpts);
                    else if (showOpts) pendingOpts = showOpts;
                    void mounting;
                },
                hide() {
                    instance?.hide?.();
                },
                update(nextOpts) {
                    if (instance) instance.update(nextOpts);
                    else if (nextOpts) pendingOpts = nextOpts;
                },
                onEscape: () => instance?.onEscape?.() || false,
                onSnapshot: () => instance?.onSnapshot?.(),
                unsavedCount: () => Number(instance?.unsavedCount?.() || 0),
                destroy() {
                    destroyed = true;
                    instance?.destroy?.();
                    instance = null;
                },
            };
        },
    };
}

export function initOrchestraLens() {
    const ctx = getContext();
    const { runPanel } = ctx || {};
    const workbench = getWorkbenchApi(ctx);

    for (const unreg of unregisters.splice(0)) unreg?.();

    const deps = {
        getSettings,
        getRuntimePresetScope,
        getActivePreset,
        getLatestOrchestrationEntry,
    };

    if (workbench) {
        // 编排归入高级版高自动化功能：仅当开启编排（或工作台处于高级模式且按需开启）时露出
        const isEnabled = () => Boolean(getSettings()?.enabled);
        const visibilityGate = { isEnabled, advancedOnly: true };
        const askProvider = Object.assign(createOrchAskProvider(getContext, deps), visibilityGate);
        const suggestProvider = Object.assign(createOrchSuggestRuleProvider(getContext, deps), visibilityGate);

        unregisters.push(
            workbench.registerWorkspace(createOrchWorkspace(visibilityGate)),
            workbench.registerAskProvider(askProvider),
            workbench.registerSuggestRuleProvider(suggestProvider),
        );
    }

    if (runPanel?.attachDock) {
        let cachedFlow = null;
        let sourcePromise = null;
        const loadSource = () => {
            if (!sourcePromise) {
                sourcePromise = import('./source-luker.js')
                    .then(({ createLukerSource }) => createLukerSource())
                    .catch((err) => {
                        sourcePromise = null;
                        throw err;
                    });
            }
            return sourcePromise;
        };
        const refreshFlow = async () => {
            if (!getSettings()?.enabled) {
                cachedFlow = null;
                return;
            }
            try {
                const source = await loadSource();
                const snap = await source.load();
                cachedFlow = buildFlow(snap.profile, { mode: snap.mode, settings: snap.settings });
            } catch (err) {
                console.warn('[orchestrator/lens] refreshFlow failed:', err);
                cachedFlow = null;
            }
        };
        if (getSettings()?.enabled) {
            void refreshFlow();
        }
        const rec = runPanel.getRunRecorder?.();
        const unsubRec = rec?.subscribe?.((kind) => {
            if (kind === 'start') void refreshFlow();
        });
        if (typeof unsubRec === 'function') unregisters.push(unsubRec);

        const openDiagnose = (runKey) => {
            const recorder = runPanel.getRunRecorder?.();
            const raw = recorder?.history?.()?.find(item => `${item.source || 'orchestrator'}:${item.runId}` === runKey || item.runId === runKey)
                || recorder?.currents?.()?.find(item => `${item.source || 'orchestrator'}:${item.runId}` === runKey || item.runId === runKey)
                || null;
            const view = raw ? buildRunView(raw, Object.keys(cachedFlow?.agents || {})) : null;
            const draft = buildDiagnoseDraft({ runKey, runView: view });
            void getWorkbenchApi(getContext())?.open?.({ page: 'ask', ws: 'orch', draft });
        };

        const getRunContext = () => {
            const c = getContext();
            const ch = c?.groupId ? null : c?.characters?.[c?.characterId];
            return {
                source: 'orchestrator',
                character: ch ? { name: ch.name || '', avatar: ch.avatar || '' } : null,
                chatId: typeof c?.getCurrentChatId === 'function' ? String(c.getCurrentChatId() || '') : '',
            };
        };

        runPanel.attachDock(runStore, {
            source: 'orchestrator',
            getRunContext,
            getFlow: () => cachedFlow,
            onInspect: (runKey) => {
                const wb = getWorkbenchApi(getContext());
                if (typeof wb?.open === 'function') {
                    void wb.open({
                        ws: 'orch',
                        subview: 'run',
                        runKey,
                        ...(wb.getUiMode?.() === 'simple' ? { chrome: 'focused' } : {}),
                    });
                    return;
                }
                openWorkspaceInPopup(createOrchWorkspace(), {
                    opts: { subview: 'run', runKey },
                    title: i18n('Orchestration'),
                });
            },
            canDiagnose: () => Boolean(getWorkbenchApi(getContext())?.open),
            onDiagnose: (runKey) => { void openDiagnose(runKey); },
        });
    }
}
