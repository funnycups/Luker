// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one way extensions reach the Workbench UI shell: its public API published
// with `registerExtensionApi('workbench', api)`. Returns null when the Workbench
// extension is disabled, missing or older than `minApiVersion`.
//
// Task-level AI assignments live in the platform layer (`./model/task-ai-assignment.js`)
// and remain directly readable and writable regardless of whether the Workbench
// extension is enabled.

import {
    readTaskAiAssignment,
    resolveTaskAiForRole,
    writeTaskAiAssignment,
} from './model/task-ai-assignment.js';

export {
    readTaskAiAssignment,
    resolveTaskAiForRole,
    writeTaskAiAssignment,
};

const defaultContext = () => globalThis.Luker?.getContext?.() ?? globalThis.lukerContext ?? null;

/**
 * @param {object} [ctx] Luker context (defaults to the live one).
 * @param {number} [minApiVersion]
 * @returns {object | null}
 */
export function getWorkbenchApi(ctx = null, minApiVersion = 1) {
    const api = (ctx || defaultContext())?.getExtensionApi?.('workbench') ?? null;
    if (!api || typeof api !== 'object') return null;
    return Number(api.apiVersion) >= minApiVersion ? api : null;
}

/**
 * Reads a task AI assignment directly from platform settings storage without
 * requiring the Workbench UI extension to be active.
 * @param {string} taskId
 * @param {object | null} [ctx]
 */
export function getTaskAiAssignment(taskId, ctx = null) {
    return readTaskAiAssignment(taskId, ctx);
}
