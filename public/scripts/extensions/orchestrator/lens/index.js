// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Orchestra Lens 入口：
//   - 向工作台注册 `orch` 工作区、AskProvider、SuggestRuleProvider 与 `orch` 迭代目标
//   - 全部挂载 `isEnabled` 与 `advancedOnly: true`，在奶人版未启用编排时完全隐身零占位
//   - 将编排器 RunStore 挂载到共享运行面板 Dock（魔杖菜单入口已交由 run-panel 中立按需注册）

import { sanitizeDirectorProfile } from '../defaults.js';
import { readAgentPresetRouting } from '../agent-resolution.js';
import { sanitizeAgendaWorkingProfile } from '../agenda-profile.js';
import {
    clearCharacterExtensionForMode,
    getCharacterActivePresetId,
    getCharacterDisplayNameByAvatar,
    getCharacterExtensionDataByAvatar,
    getCharacterIndexByAvatar,
    getRuntimePresetScope,
} from '../character-overrides.js';
import { sanitizePresetMap } from '../editable-spec.js';
import { getIterationDefaultScope } from '../editor-display.js';
import { persistGlobalPresetWrite, persistOrchestratorCharacterExtension } from '../editor-persist.js';
import { refreshUiStateFromHost } from '../editor-state.js';
import {
    ITERATION_MODE_PROMPT_DEFAULTS,
    buildAiIterationSystemPrompt,
    buildAiIterationToolSet,
    executeAiIterationToolCalls,
    getDefaultRequestSystemPrompt,
    getSettings,
} from '../main.js';
import { sanitizeLoopProfile } from '../persistence.js';
import {
    getActivePreset,
    getActivePresetId,
    getPreset,
    sanitizePresetEntry,
    writeActivePreset,
} from '../preset-library.js';
import { promptEmbedUnembeddedPresetsForCharacterApply } from '../prompt-embed-unembedded.js';
import { getLatestOrchestrationEntry } from '../snapshot-cache.js';
import { sanitizeSpec } from '../spec-schema.js';
import { buildDiagnoseDraft } from './app.js';
import { i18n } from './i18n.js';
import { createOrchIterateTarget } from './iterate-target.js';
import { buildFlow } from './model/profile.js';
import { buildRunView } from './model/run.js';
import { createOrchAskProvider, createOrchSuggestRuleProvider } from './providers.js';
import { createLukerSource } from './source-luker.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';
import { openWorkspaceInPopup } from '../../../lens-shared/workspace-popup.js';

const getContext = () => Luker.getContext();

let unregisters = [];

export async function openRunDock(ctx = getContext()) {
    if (typeof ctx?.runPanel?.openRunDock === 'function') {
        await ctx.runPanel.openRunDock();
    } else {
        await getWorkbenchApi(ctx)?.open?.({ ws: 'orch', subview: 'run' });
    }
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
                import('./app.js'),
                import('./source-luker.js'),
            ]).then(([{ mountOrchestraLens }, { createLukerSource }]) => {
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
        getDefaultRequestSystemPrompt,
        ITERATION_MODE_PROMPT_DEFAULTS,
        buildAiIterationToolSet,
        buildAiIterationSystemPrompt,
        executeAiIterationToolCalls,
        readAgentPresetRouting,
        getIterationDefaultScope,
        refreshUiStateFromHost,
        persistGlobalPresetWrite,
        persistOrchestratorCharacterExtension,
        clearCharacterExtensionForMode,
        getCharacterActivePresetId,
        getCharacterDisplayNameByAvatar,
        getCharacterExtensionDataByAvatar,
        getCharacterIndexByAvatar,
        getRuntimePresetScope,
        getActivePreset,
        getActivePresetId,
        getPreset,
        sanitizePresetEntry,
        writeActivePreset,
        sanitizeLoopProfile,
        sanitizeAgendaWorkingProfile,
        sanitizeDirectorProfile,
        sanitizeSpec,
        sanitizePresetMap,
        getLatestOrchestrationEntry,
        promptEmbedUnembeddedPresetsForCharacterApply,
    };

    if (workbench) {
        // 编排归入高级版高自动化功能：仅当开启编排（或工作台处于高级模式且按需开启）时露出
        const isEnabled = () => Boolean(getSettings()?.enabled);
        const visibilityGate = { isEnabled, advancedOnly: true };
        const askProvider = Object.assign(createOrchAskProvider(getContext, deps), visibilityGate);
        const suggestProvider = Object.assign(createOrchSuggestRuleProvider(getContext, deps), visibilityGate);
        const iterateTarget = Object.assign(createOrchIterateTarget(getContext, deps), visibilityGate);

        unregisters.push(
            workbench.registerWorkspace(createOrchWorkspace(visibilityGate)),
            workbench.registerAskProvider(askProvider),
            workbench.registerSuggestRuleProvider(suggestProvider),
            workbench.registerIterateTarget?.(iterateTarget),
        );
    }

    if (runPanel?.attachDock) {
        const source = createLukerSource();
        let cachedFlow = null;
        const refreshFlow = async () => {
            try {
                const snap = await source.load();
                cachedFlow = buildFlow(snap.profile, { mode: snap.mode, settings: snap.settings });
            } catch (err) {
                console.warn('[orchestrator/lens] refreshFlow failed:', err);
                cachedFlow = null;
            }
        };
        void refreshFlow();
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
            void getWorkbenchApi(getContext())?.open?.({ page: 'ai', ws: 'orch', draft });
        };

        runPanel.attachDock(source.runStore(), {
            source: 'orchestrator',
            getRunContext: () => source.runContext('orchestrator'),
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
            onDiagnose: getWorkbenchApi(getContext())?.open
                ? (runKey) => openDiagnose(runKey)
                : null,
        });
    }
}
