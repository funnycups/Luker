// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory Lens entry point: registers the embedded 'memory' workspace, AskProvider,
// and SuggestRuleProvider with Workbench, and starts the background tag filter
// and token recorder.

import {
    getCharacterAdvancedOverrideByAvatar,
    getCharacterSchemaOverrideByAvatar,
    getEffectiveNodeTypeSchema,
    getEffectiveSettings,
    getSchemaScopeInfo,
    persistCharacterAdvancedOverridePatch,
    persistCharacterSchemaOverride,
    removeCharacterSchemaOverride,
} from '../character-overrides.js';
import {
    commitGraphUiMutation,
    ensureMemoryStoreLoaded,
    ensureStoreSyncedWithChat,
    getChatKey,
    getDefaultNodeTypeSchema,
    getSettings,
    invalidateLatestRecallSnapshot,
    normalizeNodeTypeSchema,
    readChatRange,
    searchGraphSimilarNodes,
    syncGenerationVisibleHistoryRuntimeRegexScripts,
    syncGraphVectorsAfterMutation,
} from '../main.js';
import { getMemoryGraphReadApi } from '../read-api.js';
import { getMemoryGraphWriteApi } from '../write-api.js';
import { startTagFilter } from './filter/filter-runtime.js';
import { i18n } from './i18n.js';
import { createMemoryConfigTarget, createMemoryGraphTarget } from './iterate-targets.js';
import { createMemoryAskProvider, createMemorySuggestRuleProvider } from './providers.js';
import { startRecorder } from './token-stats.js';
import { getWorkbenchApi } from '../../../lens-shared/workbench-api.js';

const getContext = () => Luker.getContext();

let unregisters = [];
let stopBackground = null;

/**
 * The Memory Graph workspace (graph, timeline, schema, filter and settings
 * views). Registered with the Workbench when it is available; opened in a
 * standalone overlay from the native settings drawer otherwise.
 * @param {{ isEnabled?: () => boolean }} [options]
 */
export function createMemoryWorkspace({ isEnabled = () => Boolean(getSettings()?.enabled) } = {}) {
    return {
        id: 'memory',
        get title() { return i18n('Memory graph'); },
        icon: 'memory',
        order: 10,
        tone: 'memory',
        flush: true,
        isEnabled,
        mount(container, { app: hostApp, opts } = {}) {
            let instance = null;
            let pendingOpts = opts || null;
            let destroyed = false;
            const mounting = Promise.all([
                import('./app.js'),
                import('./source-luker.js'),
            ]).then(([{ mountMemoryLens }, { createLukerSource }]) => {
                if (destroyed) return;
                instance = mountMemoryLens({
                    source: createLukerSource({
                        onError: (msg) => hostApp?.toast?.(msg, { error: true }),
                    }),
                    container,
                    hostApp,
                    opts: pendingOpts,
                });
            }).catch((err) => {
                console.error('[memory-graph/lens] failed to mount workspace', err);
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

export function initMemoryLens() {
    const ctx = getContext();
    const workbench = getWorkbenchApi(ctx);

    for (const unreg of unregisters.splice(0)) unreg?.();

    const deps = {
        getSettings,
        getDefaultNodeTypeSchema,
        normalizeNodeTypeSchema,
        ensureMemoryStoreLoaded,
        ensureStoreSyncedWithChat,
        commitGraphUiMutation,
        getChatKey,
        syncGraphVectorsAfterMutation,
        readChatRange,
        searchGraphSimilarNodes,
        getMemoryGraphReadApi,
        getMemoryGraphWriteApi,
        getEffectiveSettings,
        getEffectiveNodeTypeSchema,
        getSchemaScopeInfo,
        getCharacterSchemaOverrideByAvatar,
        getCharacterAdvancedOverrideByAvatar,
        persistCharacterSchemaOverride,
        removeCharacterSchemaOverride,
        persistCharacterAdvancedOverridePatch,
        invalidateLatestRecallSnapshot,
        syncGenerationVisibleHistoryRuntimeRegexScripts,
    };

    // 按记忆图总开关状态向工作台暴露启用门控，未启用时不在完整侧栏与迭代列表中占位
    const isMemoryEnabled = () => Boolean(getSettings()?.enabled);

    if (workbench) {
        const askProvider = createMemoryAskProvider(getContext, deps);
        const suggestProvider = createMemorySuggestRuleProvider(getContext, deps);
        const configTarget = createMemoryConfigTarget(getContext, deps);
        const graphTarget = createMemoryGraphTarget(getContext, deps);
        // 直接挂载 isEnabled 属性，保留原对象上的 getter（如多语言动态 label）
        askProvider.isEnabled = isMemoryEnabled;
        suggestProvider.isEnabled = isMemoryEnabled;
        configTarget.isEnabled = isMemoryEnabled;
        graphTarget.isEnabled = isMemoryEnabled;
        unregisters.push(
            workbench.registerWorkspace(createMemoryWorkspace({ isEnabled: isMemoryEnabled })),
            workbench.registerAskProvider(askProvider),
            workbench.registerSuggestRuleProvider(suggestProvider),
            workbench.registerIterateTarget?.(configTarget),
            workbench.registerIterateTarget?.(graphTarget),
        );
    }

    stopBackground?.();
    stopBackground = null;

    const cleanups = [];
    try {
        const stopFilter = startTagFilter(getContext);
        if (typeof stopFilter === 'function') cleanups.push(stopFilter);
    } catch (err) {
        console.warn('[memory-graph/lens] tag filter unavailable', err);
    }
    const stopRec = startRecorder(getContext);
    if (typeof stopRec === 'function') cleanups.push(stopRec);
    stopBackground = () => {
        for (const fn of cleanups.splice(0)) fn?.();
    };
}
