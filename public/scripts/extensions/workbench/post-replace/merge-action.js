// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Post-card-replace worldbook merge action registered by Workbench. The action
// descriptor is lightweight for cold-start registration; its execution body
// lazily loads `./merge-runner.js` only when the user invokes the merge.

import { entryI18n } from '../entry-i18n.js';

export const POST_REPLACE_ACTION_ID = 'workbench-post-replace-merge';

const defaultGetContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/**
 * Build the "Merge in AI Assistant" action registered with core's post-replace
 * action registry.
 *
 * @param {{
 *   getContext?: () => object | null,
 *   recordHistory?: (entry: object) => Promise<string | undefined> | string | undefined,
 * }} [deps]
 */
export function buildPostReplaceMergeAction({
    getContext = defaultGetContext,
    recordHistory = null,
} = {}) {
    return {
        id: POST_REPLACE_ACTION_ID,
        label: () => entryI18n('Merge in AI Assistant'),
        description: () => entryI18n('Stage both previous and incoming world books in Workbench AI Assistant so the AI can diff them and help migrate your edits.'),
        isAvailable: () => true,
        run: async (detail) => {
            const { runPostReplaceMerge } = await import('./merge-runner.js');
            return runPostReplaceMerge(detail, { getContext, recordHistory });
        },
    };
}

export function registerPostReplaceMergeAction(context, deps = {}) {
    if (typeof context?.registerPostReplaceAction !== 'function') {
        return;
    }
    context.registerPostReplaceAction(buildPostReplaceMergeAction({
        getContext: deps.getContext || (() => context || defaultGetContext()),
        recordHistory: deps.recordHistory || null,
    }));
}
