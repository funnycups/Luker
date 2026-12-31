import { callGenericPopup, POPUP_RESULT, POPUP_TYPE } from '../../popup.js';
import { t } from '../../i18n.js';
import {
    REDOS_PROMPT_ACTIONS,
    REGEX_AI_FIX_SCRIPT_EVENT,
    REGEX_ALLOW_SLOW_SCRIPT_EVENT,
    REGEX_HARD_THRESHOLD_MS,
    REGEX_OPEN_SCRIPT_EVENT,
    createRedosReporter,
} from './redos-reporter-core.js';

export {
    REDOS_PROMPT_ACTIONS,
    REGEX_AI_FIX_SCRIPT_EVENT,
    REGEX_ALLOW_SLOW_SCRIPT_EVENT,
    REGEX_HARD_THRESHOLD_MS,
    REGEX_OPEN_SCRIPT_EVENT,
    createRedosReporter,
};

// downstream-limit(ui-layout): bounds inline popup preview height before expanding AI diagnosis drawer
const PATTERN_PREVIEW_MAX = 200;

/**
 * @param {string} scriptId
 * @param {import('./redos-reporter-core.js').RegexScriptStats} entry
 * @returns {Promise<'dismiss'|'allow'|'edit'>}
 */
async function showRegexSlowPopup(scriptId, entry) {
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
        const triggerBtn = popup.buttonControls?.querySelector('.regex-redos-ai-trigger-btn');
        if (triggerBtn instanceof HTMLElement) {
            triggerBtn.classList.add('displayNone');
        }
        const editBtn = popup.buttonControls?.querySelector(`[data-result="${POPUP_RESULT.CUSTOM2}"]`);
        if (editBtn instanceof HTMLElement) {
            editBtn.classList.add('displayNone');
        }
        const allowSlowBtn = popup.buttonControls?.querySelector(`[data-result="${POPUP_RESULT.CUSTOM1}"]`);
        if (allowSlowBtn instanceof HTMLElement) {
            allowSlowBtn.classList.add('regex-ai-fix__allow-slow-btn');
        }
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
        return REDOS_PROMPT_ACTIONS.ALLOW;
    }
    if (result === POPUP_RESULT.CUSTOM2) {
        return REDOS_PROMPT_ACTIONS.EDIT;
    }
    return REDOS_PROMPT_ACTIONS.DISMISS;
}

function truncatePattern(pat, max) {
    if (!pat) return '';
    if (pat.length <= max) return pat;
    return pat.slice(0, max);
}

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

const defaultReporter = createRedosReporter({
    showSlowScriptPrompt: showRegexSlowPopup,
    onAllowSlowScript: (detail) => {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent(REGEX_ALLOW_SLOW_SCRIPT_EVENT, { detail }));
        }
    },
    onOpenScript: (detail) => {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent(REGEX_OPEN_SCRIPT_EVENT, { detail }));
        }
    },
});

export const {
    isRegexScriptPaused,
    pauseRegexScript,
    unpauseRegexScript,
    resetRegexScriptState,
    resetAllRegexScriptState,
    getRegexScriptStats,
    getAllRegexScriptStats,
    recordRegexExecution,
} = defaultReporter;
