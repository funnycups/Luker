/**
 * Runs a sequence of startup tasks with per-task error isolation and diagnostics tracking.
 * A failing task is logged via `console.error`, recorded in `diagnostics`, and surfaced via
 * `onTaskError` without aborting independent downstream tasks.
 *
 * @param {string} stage Startup stage label
 * @param {Array<{ name: string, run: () => any } | (() => any)>} tasks Ordered startup tasks
 * @param {object} [options]
 * @param {object} [options.diagnostics] Startup diagnostics recorder
 * @param {(failure: { stage: string, name: string, error: any }) => void} [options.onTaskError] Error hook
 * @returns {Promise<{ failures: Array<{ stage: string, name: string, error: any }> }>}
 */
export async function runStartupTasks(stage, tasks, { diagnostics = null, onTaskError = null } = {}) {
    const failures = [];

    for (let index = 0; index < tasks.length; index++) {
        const entry = tasks[index];
        const isDescriptor = entry && typeof entry === 'object' && typeof entry.run === 'function';
        const name = isDescriptor ? String(entry.name || `task-${index}`) : (entry?.name || `task-${index}`);
        const run = isDescriptor ? entry.run : entry;

        diagnostics?.taskStart?.(stage, name);
        try {
            await run();
            diagnostics?.taskDone?.(stage, name);
        } catch (error) {
            console.error(`[init] Startup task "${name}" failed in stage "${stage}":`, error);
            diagnostics?.taskFailed?.(stage, name, error);
            const failure = { stage, name, error };
            failures.push(failure);
            if (typeof onTaskError === 'function') {
                try {
                    onTaskError(failure);
                } catch (hookError) {
                    console.error('[init] Startup task error handler failed:', hookError);
                }
            }
        }
    }

    return { failures };
}
