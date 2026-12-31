// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Threshold in milliseconds for declaring a single regex execution catastrophic.
 * Anything longer than this on one script is treated as ReDoS-suspect and the script
 * is paused for the rest of the session.
 */
export const REGEX_HARD_THRESHOLD_MS = 500;

/**
 * Event dispatched when the user clicks "Edit" inside the slow-script popup.
 * The regex extension's `index.js` listens for this on `window` and navigates
 * to the regex editor for the given script id.
 */
export const REGEX_OPEN_SCRIPT_EVENT = 'luker:regex:open-script';

/**
 * Event dispatched when the user clicks "Allow anyway" inside the slow-script popup.
 * The regex extension's `index.js` listens for this on `window`, persists the
 * decision on the regex script itself, and re-renders the chat so the script
 * applies to the current message immediately.
 */
export const REGEX_ALLOW_SLOW_SCRIPT_EVENT = 'luker:regex:allow-slow-script';

/**
 * 在慢正则弹窗点击「AI 诊断修复」时派发的事件；携带原弹窗挂载容器与样本，支持在原弹窗内就地展开。
 */
export const REGEX_AI_FIX_SCRIPT_EVENT = 'luker:regex:ai-fix-script';

export const REDOS_PROMPT_ACTIONS = Object.freeze({
    DISMISS: 'dismiss',
    ALLOW: 'allow',
    EDIT: 'edit',
});

/**
 * @typedef {object} RegexScriptStats
 * @property {number} hits
 * @property {number} totalMs
 * @property {number} peakMs
 * @property {string} name
 * @property {string} pattern
 * @property {string} lastSample
 */

/**
 * Creates a DOM-free state machine for tracking slow regex executions,
 * auto-pausing suspect scripts, and coordinating user prompt decisions.
 *
 * @param {object} [deps]
 * @param {(scriptId: string, entry: RegexScriptStats) => Promise<'dismiss'|'allow'|'edit'|null|undefined>} [deps.showSlowScriptPrompt]
 * @param {(detail: { id: string }) => void} [deps.onAllowSlowScript]
 * @param {(detail: { id: string }) => void} [deps.onOpenScript]
 */
export function createRedosReporter({
    showSlowScriptPrompt = async () => REDOS_PROMPT_ACTIONS.DISMISS,
    onAllowSlowScript = null,
    onOpenScript = null,
} = {}) {
    /** @type {Set<string>} Script ids paused for the rest of this session. */
    const pausedScripts = new Set();

    /** @type {Set<string>} Script ids whose popup has already been shown this session. */
    const popupShownScripts = new Set();

    /** @type {Set<string>} Session cache of script ids the user opted into running slowly. */
    const userAllowedSlowScripts = new Set();

    /** @type {Map<string, RegexScriptStats>} */
    const stats = new Map();

    /** @type {string[]} Queue of script ids waiting for popup display. */
    const popupQueue = [];
    let popupQueueProcessing = false;
    let popupQueueTimer = null;

    function isRegexScriptPaused(scriptId) {
        if (!scriptId) return false;
        return pausedScripts.has(String(scriptId));
    }

    function pauseRegexScript(scriptId) {
        if (!scriptId) return;
        pausedScripts.add(String(scriptId));
    }

    function unpauseRegexScript(scriptId) {
        if (!scriptId) return false;
        return pausedScripts.delete(String(scriptId));
    }

    function resetRegexScriptState(scriptId) {
        if (!scriptId) return;
        const id = String(scriptId);
        pausedScripts.delete(id);
        popupShownScripts.delete(id);
        userAllowedSlowScripts.delete(id);
        stats.delete(id);
    }

    function resetAllRegexScriptState() {
        if (popupQueueTimer !== null) {
            clearTimeout(popupQueueTimer);
            popupQueueTimer = null;
        }
        popupQueueProcessing = false;
        pausedScripts.clear();
        popupShownScripts.clear();
        stats.clear();
        popupQueue.length = 0;
    }

    function getRegexScriptStats(scriptId) {
        if (!scriptId) return undefined;
        return stats.get(String(scriptId));
    }

    function getAllRegexScriptStats() {
        return Array.from(stats.entries()).map(([id, entry]) => ({
            id,
            name: entry.name,
            hits: entry.hits,
            totalMs: entry.totalMs,
            peakMs: entry.peakMs,
            pattern: entry.pattern,
        }));
    }

    async function handlePromptForScript(scriptId) {
        const entry = stats.get(scriptId);
        if (!entry) return;
        const displayName = entry.name || scriptId;
        const action = await showSlowScriptPrompt(scriptId, entry);
        if (action === REDOS_PROMPT_ACTIONS.ALLOW) {
            userAllowedSlowScripts.add(scriptId);
            unpauseRegexScript(scriptId);
            console.info('[Regex] Script re-enabled by user (will not auto-pause again)', { id: scriptId, name: displayName });
            setTimeout(() => {
                try {
                    onAllowSlowScript?.({ id: scriptId });
                } catch (error) {
                    console.warn('[Regex] Failed to dispatch allow-slow event', { id: scriptId, error });
                }
            }, 0);
        } else if (action === REDOS_PROMPT_ACTIONS.EDIT) {
            setTimeout(() => {
                try {
                    onOpenScript?.({ id: scriptId });
                } catch (error) {
                    console.warn('[Regex] Failed to dispatch open-script event', { id: scriptId, error });
                }
            }, 0);
        }
    }

    async function processPopupQueue() {
        popupQueueTimer = null;
        try {
            while (popupQueue.length > 0) {
                const id = popupQueue.shift();
                try {
                    await handlePromptForScript(id);
                } catch (error) {
                    console.warn('[Regex] Failed to show slow-script popup', { id, error });
                }
            }
        } finally {
            popupQueueProcessing = false;
        }
    }

    function queuePopup(scriptId) {
        popupQueue.push(scriptId);
        if (popupQueueProcessing) return;
        popupQueueProcessing = true;
        popupQueueTimer = setTimeout(processPopupQueue, 0);
    }

    function recordRegexExecution(script, elapsedMs, sampleText = '') {
        if (!script || !script.id) return;
        const id = String(script.id);
        let entry = stats.get(id);
        if (!entry) {
            entry = { hits: 0, totalMs: 0, peakMs: 0, name: '', pattern: '', lastSample: '' };
            stats.set(id, entry);
        }
        entry.hits += 1;
        entry.totalMs += elapsedMs;
        if (elapsedMs > entry.peakMs) entry.peakMs = elapsedMs;
        if (script.scriptName) entry.name = String(script.scriptName);
        if (script.findRegex) entry.pattern = String(script.findRegex);
        if (elapsedMs >= REGEX_HARD_THRESHOLD_MS && typeof sampleText === 'string' && sampleText.length > 0) {
            entry.lastSample = sampleText;
        }

        if (elapsedMs >= REGEX_HARD_THRESHOLD_MS && !pausedScripts.has(id)) {
            if (script.allowSlow || userAllowedSlowScripts.has(id)) {
                return;
            }
            pausedScripts.add(id);
            console.warn('[Regex] Pausing script due to slow execution', {
                id,
                name: entry.name,
                elapsedMs: Math.round(elapsedMs),
                peakMs: Math.round(entry.peakMs),
                totalMs: Math.round(entry.totalMs),
                hits: entry.hits,
            });
            if (!popupShownScripts.has(id)) {
                popupShownScripts.add(id);
                queuePopup(id);
            }
        }
    }

    return Object.freeze({
        isRegexScriptPaused,
        pauseRegexScript,
        unpauseRegexScript,
        resetRegexScriptState,
        resetAllRegexScriptState,
        getRegexScriptStats,
        getAllRegexScriptStats,
        recordRegexExecution,
    });
}
