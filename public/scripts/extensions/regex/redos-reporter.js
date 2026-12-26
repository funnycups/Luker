import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../popup.js';
import { t } from '../../i18n.js';

/**
 * Threshold in milliseconds for declaring a single regex execution catastrophic.
 * Anything longer than this on one script is treated as ReDoS-suspect and the script
 * is paused for the rest of the session.
 */
export const REGEX_HARD_THRESHOLD_MS = 500;

/**
 * Maximum length of the pattern preview shown in the popup, in characters.
 */
const PATTERN_PREVIEW_MAX = 200;

/** @type {Set<string>} Script ids paused for the rest of this session. */
const pausedScripts = new Set();

/** @type {Set<string>} Script ids whose popup has already been shown this session. */
const popupShownScripts = new Set();

/**
 * Session cache of script ids the user has explicitly opted into running slowly.
 * The authoritative decision is persisted on the script itself (`allowSlow`); this
 * set keeps the decision effective immediately, before the persistence round-trip
 * completes, and covers runtime scripts that have no persisted storage.
 *
 * @type {Set<string>}
 */
const userAllowedSlowScripts = new Set();

/**
 * @typedef {object} RegexScriptStats
 * @property {number} hits
 * @property {number} totalMs
 * @property {number} peakMs
 * @property {string} name
 * @property {string} pattern
 * @property {string} lastSample
 */

/** @type {Map<string, RegexScriptStats>} */
const stats = new Map();

/** @type {string[]} Queue of script ids waiting for popup display. */
const popupQueue = [];
let popupQueueProcessing = false;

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

/**
 * @param {string|null|undefined} scriptId
 * @returns {boolean}
 */
export function isRegexScriptPaused(scriptId) {
    if (!scriptId) return false;
    return pausedScripts.has(String(scriptId));
}

/**
 * @param {string|null|undefined} scriptId
 * @returns {void}
 */
export function pauseRegexScript(scriptId) {
    if (!scriptId) return;
    pausedScripts.add(String(scriptId));
}

/**
 * @param {string|null|undefined} scriptId
 * @returns {boolean} true if the script was paused before
 */
export function unpauseRegexScript(scriptId) {
    if (!scriptId) return false;
    return pausedScripts.delete(String(scriptId));
}

/**
 * Clears all session state for the given script id: pause, popup-shown flag,
 * user-accepted-slow cache, and stats. Call this when a script is edited and
 * saved, since the stored pattern may have changed and the previous evaluation
 * no longer applies. The persisted `allowSlow` decision lives on the script
 * itself and is intentionally not touched here; it is cleared only when the
 * script is deleted.
 *
 * @param {string|null|undefined} scriptId
 * @returns {void}
 */
export function resetRegexScriptState(scriptId) {
    if (!scriptId) return;
    const id = String(scriptId);
    pausedScripts.delete(id);
    popupShownScripts.delete(id);
    userAllowedSlowScripts.delete(id);
    stats.delete(id);
}

/**
 * Clears session detection state for every script. Called when performance
 * detection is turned off so scripts paused by an earlier execution can run
 * again and pending warnings do not surface.
 *
 * @returns {void}
 */
export function resetAllRegexScriptState() {
    pausedScripts.clear();
    popupShownScripts.clear();
    stats.clear();
    popupQueue.length = 0;
}

/**
 * @param {string|null|undefined} scriptId
 * @returns {RegexScriptStats|undefined}
 */
export function getRegexScriptStats(scriptId) {
    if (!scriptId) return undefined;
    return stats.get(String(scriptId));
}

/**
 * Returns cloned summary statistics for every recorded regex script, omitting
 * raw message samples so performance reports stay compact.
 *
 * @returns {Array<{ id: string, name: string, hits: number, totalMs: number, peakMs: number, pattern: string }>}
 */
export function getAllRegexScriptStats() {
    return Array.from(stats.entries()).map(([id, entry]) => ({
        id,
        name: entry.name,
        hits: entry.hits,
        totalMs: entry.totalMs,
        peakMs: entry.peakMs,
        pattern: entry.pattern,
    }));
}

/**
 * Records a single regex execution. If the elapsed time crosses the hard threshold,
 * the script is auto-paused and the user is notified via popup (once per session).
 *
 * @param {{id?:string, scriptName?:string, findRegex?:string, allowSlow?:boolean}|null|undefined} script
 * @param {number} elapsedMs
 * @param {string} [sampleText=''] Retained by reference only when execution reaches REGEX_HARD_THRESHOLD_MS
 * @returns {void}
 */
export function recordRegexExecution(script, elapsedMs, sampleText = '') {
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
            // The user has explicitly accepted that this script is slow. Track
            // stats but do not auto-pause and do not surface a popup.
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

/**
 * @param {string} scriptId
 */
function queuePopup(scriptId) {
    popupQueue.push(scriptId);
    if (popupQueueProcessing) return;
    popupQueueProcessing = true;
    setTimeout(processPopupQueue, 0);
}

async function processPopupQueue() {
    try {
        while (popupQueue.length > 0) {
            const id = popupQueue.shift();
            try {
                await showRegexSlowPopup(id);
            } catch (error) {
                console.warn('[Regex] Failed to show slow-script popup', { id, error });
            }
        }
    } finally {
        popupQueueProcessing = false;
    }
}

/**
 * @param {string} scriptId
 */
async function showRegexSlowPopup(scriptId) {
    const entry = stats.get(scriptId);
    if (!entry) return;

    const peakMs = Math.round(entry.peakMs);
    const totalMs = Math.round(entry.totalMs);
    const truncatedPattern = truncatePattern(entry.pattern, PATTERN_PREVIEW_MAX);
    const displayName = entry.name || scriptId;

    const { container, aiSlot } = buildPopupContent({
        name: displayName,
        peakMs,
        totalMs,
        hits: entry.hits,
        truncatedPattern,
        wasTruncated: entry.pattern.length > PATTERN_PREVIEW_MAX,
    });

    /** @type {import('../../popup.js').Popup | null} */
    let activePopup = null;
    let aiExpanded = false;
    /** @type {(() => void) | null} */
    let aiCleanup = null;
    const aiFooterHost = document.createElement('div');
    aiFooterHost.className = 'regex-ai-fix__popup-footer-host';

    /**
     * 可重入地补齐弹窗展开态样式与统一吸底底栏，解决入场动画期间（onOpen 尚未触发）提前点击触发按钮的竞态。
     * @param {import('../../popup.js').Popup | null} popup 弹窗实例
     */
    const applyExpandedPopupChrome = (popup) => {
        if (!popup) {
            return;
        }
        if (popup.dlg) {
            popup.dlg.classList.add('regex-ai-fix-dialog--expanded', 'regex-ai-fix-dialog--unified-footer');
        }
        // 展开后隐藏重复的触发按钮与「编辑」按钮（统一吸底栏内提供送入编辑器与主动作）
        const triggerBtn = popup.buttonControls?.querySelector('.regex-redos-ai-trigger-btn');
        if (triggerBtn instanceof HTMLElement) {
            triggerBtn.classList.add('displayNone');
        }
        const editBtn = popup.buttonControls?.querySelector(`[data-result="${POPUP_RESULT.CUSTOM2}"]`);
        if (editBtn instanceof HTMLElement) {
            editBtn.classList.add('displayNone');
        }
        // 弱化「始终允许」并打标便于吸底栏统一排序
        const allowSlowBtn = popup.buttonControls?.querySelector(`[data-result="${POPUP_RESULT.CUSTOM1}"]`);
        if (allowSlowBtn instanceof HTMLElement) {
            allowSlowBtn.classList.add('regex-ai-fix__allow-slow-btn');
        }
        // 将原生「知道了」降级为中性「关闭」，取消蓝色/红色默认主按钮高亮，避免与「应用并重载」抢焦点
        const okBtn = popup.okButton || popup.buttonControls?.querySelector('.popup-button-ok');
        if (okBtn instanceof HTMLElement) {
            okBtn.classList.remove('menu_button_default');
            okBtn.classList.add('regex-ai-fix__popup-close-btn');
            okBtn.textContent = t`Close`;
            okBtn.dataset.i18n = 'Close';
        }
        if (popup.buttonControls && aiFooterHost.parentElement !== popup.buttonControls) {
            popup.buttonControls.prepend(aiFooterHost);
        }
    };

    const expandInlineAiFixer = () => {
        if (aiExpanded) {
            applyExpandedPopupChrome(activePopup);
            return;
        }
        aiExpanded = true;
        container.classList.add('is-ai-expanded');
        aiSlot.classList.remove('displayNone');
        applyExpandedPopupChrome(activePopup);
        let handled = false;
        const showMountError = (message) => {
            aiSlot.innerHTML = '';
            const box = document.createElement('div');
            box.className = 'regex-ai-fix__error';
            box.textContent = message;
            aiSlot.appendChild(box);
            const editBtn = activePopup?.buttonControls?.querySelector(`[data-result="${POPUP_RESULT.CUSTOM2}"]`);
            if (editBtn instanceof HTMLElement) {
                editBtn.classList.remove('displayNone');
            }
        };
        try {
            window.dispatchEvent(new CustomEvent(REGEX_AI_FIX_SCRIPT_EVENT, {
                detail: {
                    id: scriptId,
                    sample: entry.lastSample || '',
                    stats: {
                        hits: entry.hits,
                        totalMs: entry.totalMs,
                        peakMs: entry.peakMs,
                        name: entry.name,
                        pattern: entry.pattern,
                    },
                    mountContainer: aiSlot,
                    footerContainer: aiFooterHost,
                    popup: activePopup,
                    getPopup: () => activePopup,
                    markHandled: () => {
                        handled = true;
                    },
                    onMountError: showMountError,
                    registerCleanup: (fn) => {
                        handled = true;
                        aiCleanup = typeof fn === 'function' ? fn : null;
                    },
                },
            }));
            if (!handled && aiSlot.childElementCount === 0) {
                showMountError(t`Regex AI fixer is unavailable.`);
            }
        } catch (error) {
            console.error('[Regex] Failed to dispatch AI fix event', { id: scriptId, error });
            showMountError(t`Failed to open AI diagnosis panel.`);
        }
    };

    const result = await callGenericPopup(container, POPUP_TYPE.TEXT, '', {
        okButton: t`Got it`,
        cancelButton: false,
        customButtons: [
            {
                text: t`AI Diagnose & Fix`,
                icon: 'fa-wand-magic-sparkles',
                classes: ['regex-redos-ai-trigger-btn'],
                action: expandInlineAiFixer,
            },
            { text: t`Edit`, result: POPUP_RESULT.CUSTOM2 },
            {
                text: t`Allow anyway`,
                result: POPUP_RESULT.CUSTOM1,
                tooltip: t`This script will no longer be auto-paused, even if it remains slow.`,
            },
        ],
        wide: false,
        allowVerticalScrolling: true,
        defaultResult: POPUP_RESULT.AFFIRMATIVE,
        onOpen: (popup) => {
            activePopup = popup;
            if (aiExpanded) {
                applyExpandedPopupChrome(activePopup);
            }
        },
        onClose: () => {
            try {
                aiCleanup?.();
            } finally {
                aiCleanup = null;
                aiFooterHost.remove();
                activePopup = null;
            }
        },
    });

    if (result === POPUP_RESULT.CUSTOM1) {
        // The user explicitly accepted the slow execution. Cache the decision for
        // this session and ask the regex extension to persist it on the script
        // itself and re-render the chat so it applies right away.
        userAllowedSlowScripts.add(scriptId);
        unpauseRegexScript(scriptId);
        console.info('[Regex] Script re-enabled by user (will not auto-pause again)', { id: scriptId, name: displayName });
        setTimeout(() => {
            try {
                window.dispatchEvent(new CustomEvent(REGEX_ALLOW_SLOW_SCRIPT_EVENT, {
                    detail: { id: scriptId },
                }));
            } catch (error) {
                console.warn('[Regex] Failed to dispatch allow-slow event', { id: scriptId, error });
            }
        }, 0);
    } else if (result === POPUP_RESULT.CUSTOM2) {
        // Defer to next tick so the current popup fully closes before the editor opens
        setTimeout(() => {
            try {
                window.dispatchEvent(new CustomEvent(REGEX_OPEN_SCRIPT_EVENT, {
                    detail: { id: scriptId },
                }));
            } catch (error) {
                console.warn('[Regex] Failed to dispatch open-script event', { id: scriptId, error });
            }
        }, 0);
    }
}

/**
 * @param {string} pat
 * @param {number} max
 * @returns {string}
 */
function truncatePattern(pat, max) {
    if (!pat) return '';
    if (pat.length <= max) return pat;
    return pat.slice(0, max);
}

/**
 * Builds the popup body using DOM APIs (textContent only) to avoid any HTML injection.
 *
 * @param {{name:string, peakMs:number, totalMs:number, hits:number, truncatedPattern:string, wasTruncated:boolean}} params
 * @returns {{ container: HTMLElement, aiSlot: HTMLElement }}
 */
function buildPopupContent({ name, peakMs, totalMs, hits, truncatedPattern, wasTruncated }) {
    const container = document.createElement('div');
    container.classList.add('regex-redos-warn');

    const header = document.createElement('div');
    header.className = 'regex-redos-warn__header';

    const heading = document.createElement('h4');
    heading.className = 'regex-redos-warn__heading';
    heading.textContent = t`Regex script is slow`;
    header.appendChild(heading);

    const badge = document.createElement('span');
    badge.className = 'regex-redos-warn__pill';
    badge.textContent = `${peakMs}ms`;
    header.appendChild(badge);
    container.appendChild(header);

    const summary = document.createElement('p');
    summary.className = 'regex-redos-warn__summary';
    summary.textContent = t`Script "${name}" took ${peakMs}ms on a single message and was paused for this session.`;
    container.appendChild(summary);

    const extraBody = document.createElement('div');
    extraBody.className = 'regex-redos-warn__details';

    const cause = document.createElement('p');
    cause.textContent = t`This usually indicates catastrophic backtracking. Common causes: leading [\\s\\S]* / .*, nested quantifiers, unbounded lookahead.`;
    extraBody.appendChild(cause);

    const advice = document.createElement('p');
    advice.textContent = t`Suggestion: review or replace the pattern.`;
    extraBody.appendChild(advice);

    if (truncatedPattern) {
        const details = document.createElement('details');
        const detailsSummary = document.createElement('summary');
        detailsSummary.textContent = t`Pattern preview`;
        details.appendChild(detailsSummary);

        const pre = document.createElement('pre');
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.wordBreak = 'break-all';
        const code = document.createElement('code');
        code.textContent = wasTruncated ? truncatedPattern + '…' : truncatedPattern;
        pre.appendChild(code);
        details.appendChild(pre);
        extraBody.appendChild(details);
    }

    const meta = document.createElement('p');
    meta.classList.add('opacity50p', 'regex-redos-warn__meta');
    meta.textContent = t`Hits this session: ${hits} · Total time: ${totalMs}ms`;
    extraBody.appendChild(meta);

    container.appendChild(extraBody);

    const aiSlot = document.createElement('div');
    aiSlot.className = 'regex-redos-ai-slot displayNone';
    container.appendChild(aiSlot);

    return { container, aiSlot };
}
