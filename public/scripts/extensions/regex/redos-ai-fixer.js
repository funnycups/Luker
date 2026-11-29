/**
 * Inline AI diagnosis & isolated sandbox UI panel for slow regex scripts.
 *
 * Mounts in-place with zero nested popups:
 * - `mode: 'popup'`: expands inside the active slow-script warning dialog and
 *   mounts primary actions into the dialog's native `.popup-controls` footer.
 * - `mode: 'editor'`: expands as a collapsible drawer inside the regex editor
 *   or read-only plugin script viewer.
 */
import { t } from '../../i18n.js';
import { ensureStylesheetInjected, renderInlineTextDiffElement } from '../../iteration-library/text-diff.js';
import { SCRIPT_TYPE_UNKNOWN } from './engine.js';
import { REGEX_HARD_THRESHOLD_MS } from './redos-reporter.js';
import {
    parseRegexLiteral,
    preprocessScriptForSandbox,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
    runCandidateVerification,
    runBaselineComparison,
} from './redos-ai-sandbox.js';
import {
    AI_FIX_PROFILE_STORAGE_KEY,
    AI_FIX_DEFAULT_MAX_TOKENS,
    REGRESSION_CHAT_WINDOW,
    PROMPT_EXTRA_CHAT_WINDOW,
    EDITOR_PROMPT_CHAT_WINDOW,
    getSavedAiFixProfileId,
    saveAiFixProfileId,
    cloneRegexScriptData,
    buildBackupScriptName,
    collectRegressionSamples,
    selectPromptSamples,
    formatScopeLabel,
    buildDiagnosisMessages,
    parseAiFixResponse,
    buildRetryFeedback,
    getAvailableConnectionProfiles,
    extractErrorMessage,
    escapeMacrosForGenerateRaw,
    requestAiDiagnosis,
    locateRegexScriptById,
    applyRegexScriptPatch,
} from './redos-ai-core.js';

export {
    AI_FIX_PROFILE_STORAGE_KEY,
    AI_FIX_DEFAULT_MAX_TOKENS,
    REGRESSION_CHAT_WINDOW,
    PROMPT_EXTRA_CHAT_WINDOW,
    EDITOR_PROMPT_CHAT_WINDOW,
    getSavedAiFixProfileId,
    saveAiFixProfileId,
    cloneRegexScriptData,
    buildBackupScriptName,
    collectRegressionSamples,
    selectPromptSamples,
    formatScopeLabel,
    buildDiagnosisMessages,
    parseAiFixResponse,
    buildRetryFeedback,
    getAvailableConnectionProfiles,
    extractErrorMessage,
    escapeMacrosForGenerateRaw,
    requestAiDiagnosis,
    locateRegexScriptById,
    applyRegexScriptPatch,
    parseRegexLiteral,
    preprocessScriptForSandbox,
    buildSandboxWorkerSource,
    createSandboxWorkerSession,
    runSingleSampleInWorker,
    runCandidateVerification,
    runBaselineComparison,
};

/**
 * Formats millisecond durations for compact UI display.
 * @param {number | null | undefined} ms Duration in milliseconds
 * @returns {string}
 */
function formatElapsedMs(ms) {
    if (!Number.isFinite(ms) || ms === null || ms === undefined) {
        return '--';
    }
    if (ms >= 1000) {
        return `${(ms / 1000).toFixed(1)}s`;
    }
    if (ms < 1) {
        return `${Math.max(0.1, Number(ms.toFixed(1)))}ms`;
    }
    if (ms < 10) {
        return `${ms.toFixed(1)}ms`;
    }
    return `${Math.round(ms)}ms`;
}

/**
 * Formats live stopwatch seconds during long-running diagnosis or sandbox runs.
 * @param {number} ms Elapsed milliseconds
 * @returns {string}
 */
function formatLiveStopwatch(ms) {
    const safeMs = Math.max(0, Number(ms) || 0);
    return `${(safeMs / 1000).toFixed(1)}s`;
}

/**
 * Translates structured sandbox or parser error codes into localized messages.
 * @param {string | null | undefined} errorCode Error code
 * @param {string} [errorFlags=''] Invalid flags string if applicable
 * @param {string} [fallbackDetail=''] Raw detail message
 * @returns {string}
 */
function localizeSandboxError(errorCode, errorFlags = '', fallbackDetail = '') {
    switch (errorCode) {
        case 'empty_pattern':
            return t`Regex pattern is empty.`;
        case 'multiline_pattern':
            return t`Regex literal must be single-line. Use \\n instead of raw line breaks.`;
        case 'surrounding_whitespace':
            return t`Delimited regex literal must not have leading or trailing whitespace.`;
        case 'invalid_flags':
            return t`Unsupported or duplicate regex flags "${errorFlags}". Only unique flags from g, i, m, s, u are allowed.`;
        case 'worker_unavailable':
            return t`Isolated sandbox Worker is unavailable in this environment.`;
        case 'candidate_slow':
            return fallbackDetail || t`Candidate exceeded the slow-script threshold.`;
        case 'syntax_error':
            return fallbackDetail ? t`Syntax error: ${fallbackDetail}` : t`Invalid regular expression syntax.`;
        case 'worker_error':
        case 'runtime_error':
            return fallbackDetail ? t`Sandbox execution error: ${fallbackDetail}` : t`Sandbox execution failed.`;
        default:
            return fallbackDetail || t`Verification failed`;
    }
}

/**
 * Translates coded diagnosis errors thrown by response parsing or request dispatch.
 * @param {unknown} error Thrown error
 * @returns {string}
 */
function localizeDiagnosisError(error) {
    const code = error && typeof error === 'object' ? /** @type {{ code?: string }} */ (error).code : '';
    switch (code) {
        case 'empty_response':
            return t`AI returned an empty response.`;
        case 'invalid_json':
            return t`Could not parse a valid JSON object from AI response.`;
        case 'missing_find_regex':
            return t`AI response is missing a non-empty findRegex field.`;
        default:
            return extractErrorMessage(error);
    }
}

/**
 * I18n adapter for `iteration-library/text-diff.js`.
 * @param {string} key Source key
 * @returns {string}
 */
function diffI18n(key) {
    switch (key) {
        case 'Line diff': return t`Line diff`;
        case 'Expand diff': return t`Expand diff`;
        case 'Resize diff columns': return t`Resize diff columns`;
        case 'field': return t`Pattern`;
        default: return key;
    }
}

/**
 * Escapes HTML special characters for button inner label spans.
 * @param {string} value Raw text
 * @returns {string}
 */
function escapeTextNode(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}

/**
 * Populates the connection profile `<select>` and restores the saved profile ID.
 * @param {HTMLSelectElement} selectEl Target select element
 * @param {{ preferCurrentValue?: boolean }} [options]
 * @returns {{ fellBackToMainApi: boolean, selectedId: string, loadError: string | null }}
 */
function populateProfileSelect(selectEl, { preferCurrentValue = false } = {}) {
    const previousValue = String(selectEl.value || '').trim();
    selectEl.innerHTML = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = t`Current Main API`;
    selectEl.appendChild(defaultOpt);

    const { profiles, error: loadError } = getAvailableConnectionProfiles();
    for (const profile of profiles) {
        if (!profile?.id) {
            continue;
        }
        const opt = document.createElement('option');
        opt.value = String(profile.id);
        const modelSuffix = profile.model ? ` (${profile.model})` : '';
        opt.textContent = `${profile.name || profile.id}${modelSuffix}`;
        selectEl.appendChild(opt);
    }

    const desiredId = preferCurrentValue ? previousValue : getSavedAiFixProfileId();
    const hasDesired = Boolean(desiredId) && [...selectEl.options].some(option => option.value === desiredId);
    if (hasDesired) {
        selectEl.value = desiredId;
        return { fellBackToMainApi: false, selectedId: desiredId, loadError };
    }

    selectEl.value = '';
    if (!preferCurrentValue && desiredId) {
        saveAiFixProfileId('');
    }
    return {
        fellBackToMainApi: Boolean(preferCurrentValue && previousValue),
        selectedId: '',
        loadError,
    };
}

/**
 * Renders an inline error block inside a host container (used both by the
 * mounted panel and by callers when mounting itself fails so the popup never
 * gets stuck in a blank expanded state).
 * @param {HTMLElement} container Host element
 * @param {string} message Localized error message
 */
export function renderRegexAiFixErrorState(container, message) {
    if (!(container instanceof HTMLElement)) {
        return;
    }
    container.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'regex-ai-fix__error';

    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-triangle-exclamation fa-fw';
    icon.setAttribute('aria-hidden', 'true');
    box.appendChild(icon);

    const text = document.createElement('span');
    text.textContent = message;
    box.appendChild(text);

    container.appendChild(box);
}

/**
 * Mounts the unified inline AI diagnosis & sandbox verification panel.
 *
 * @param {{
 *   container: HTMLElement,
 *   footerContainer?: HTMLElement | null,
 *   mode?: 'popup' | 'editor',
 *   getScript: () => object,
 *   scriptType: number,
 *   target?: any,
 *   readOnly?: boolean,
 *   runtimeOwner?: string,
 *   triggerSample?: string,
 *   stats?: { peakMs?: number, hits?: number, totalMs?: number } | null,
 *   autoStart?: boolean,
 *   onApplySaved?: (result: { findRegex: string, replaceString: string, backupScript: object | null, updatedScript: object }) => Promise<void> | void,
 *   onFillEditor?: (candidate: { findRegex: string, replaceString: string }) => Promise<void> | void,
 *   onClosePanel?: () => void,
 *   requestDiagnosisFn?: typeof requestAiDiagnosis,
 *   runCandidateFn?: typeof runCandidateVerification,
 *   runBaselineFn?: typeof runBaselineComparison,
 *   applyPatchFn?: typeof applyRegexScriptPatch,
 * }} options
 * @returns {{ runDiagnosis: () => Promise<void>, refreshActionState: () => void, stopBaseline: () => void, destroy: () => void }}
 */
export function mountRegexAiFixPanel(options) {
    const {
        container,
        footerContainer = null,
        mode = 'popup',
        getScript,
        scriptType,
        target = null,
        readOnly = false,
        runtimeOwner = '',
        triggerSample = '',
        stats = null,
        autoStart = mode === 'popup',
        onApplySaved = null,
        onFillEditor = null,
        onClosePanel = null,
        requestDiagnosisFn = requestAiDiagnosis,
        runCandidateFn = runCandidateVerification,
        runBaselineFn = runBaselineComparison,
        applyPatchFn = applyRegexScriptPatch,
    } = options;

    ensureStylesheetInjected();

    const hasExternalFooter = footerContainer instanceof HTMLElement;

    let abortController = null;
    let baselineAbortController = null;
    let loadingTimerId = null;
    let baselineTimerId = null;
    let isRunning = false;
    let isDestroyed = false;
    let activeRunId = 0;
    let latestResult = null;
    let appliedCandidate = null;
    let isApplying = false;
    let helpVisible = false;

    const clearLoadingTimer = () => {
        if (loadingTimerId !== null) {
            clearInterval(loadingTimerId);
            loadingTimerId = null;
        }
    };

    const clearBaselineTimer = () => {
        if (baselineTimerId !== null) {
            clearInterval(baselineTimerId);
            baselineTimerId = null;
        }
    };

    const stopBaseline = () => {
        clearBaselineTimer();
        if (baselineAbortController) {
            baselineAbortController.abort();
            baselineAbortController = null;
        }
    };

    const root = document.createElement('div');
    root.className = `regex-ai-fix-panel regex-ai-fix-panel--${mode}${hasExternalFooter ? ' regex-ai-fix-panel--external-footer' : ''}`;

    // === Header ===
    const header = document.createElement('div');
    header.className = 'regex-ai-fix__header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'regex-ai-fix__title-group';

    const titleIcon = document.createElement('i');
    titleIcon.className = 'fa-solid fa-wand-magic-sparkles regex-ai-fix__sparkle';
    titleIcon.setAttribute('aria-hidden', 'true');
    titleGroup.appendChild(titleIcon);

    const titleText = document.createElement('span');
    titleText.className = 'regex-ai-fix__title';
    titleText.textContent = mode === 'editor' ? t`AI Diagnose & Optimize` : t`AI Diagnose & Fix`;
    titleGroup.appendChild(titleText);

    const scopeBadge = document.createElement('span');
    scopeBadge.className = `regex-ai-fix__badge ${readOnly ? 'regex-ai-fix__badge--readonly' : 'regex-ai-fix__badge--scope'}`;
    scopeBadge.textContent = formatScopeLabel(scriptType, readOnly, runtimeOwner);
    titleGroup.appendChild(scopeBadge);

    header.appendChild(titleGroup);

    const controlsGroup = document.createElement('div');
    controlsGroup.className = 'regex-ai-fix__controls';

    const profileSelect = document.createElement('select');
    profileSelect.className = 'text_pole regex-ai-fix__profile-select';
    profileSelect.setAttribute('aria-label', t`Connection Profile`);
    const initialProfiles = populateProfileSelect(profileSelect);
    if (initialProfiles.loadError) {
        profileSelect.title = initialProfiles.loadError;
    }
    profileSelect.addEventListener('change', () => {
        saveAiFixProfileId(profileSelect.value);
    });
    controlsGroup.appendChild(profileSelect);

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-compact';
    retryBtn.innerHTML = `<i class="fa-solid fa-rotate-right fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Re-diagnose`)}</span>`;
    controlsGroup.appendChild(retryBtn);

    const helpBtn = document.createElement('button');
    helpBtn.type = 'button';
    helpBtn.className = 'menu_button regex-ai-fix__icon-btn';
    helpBtn.title = t`How AI diagnosis & sandbox verification works`;
    helpBtn.setAttribute('aria-label', t`Help`);
    helpBtn.innerHTML = '<i class="fa-solid fa-circle-question fa-fw" aria-hidden="true"></i>';
    controlsGroup.appendChild(helpBtn);

    header.appendChild(controlsGroup);

    if (mode === 'editor' && typeof onClosePanel === 'function') {
        const closeIconBtn = document.createElement('button');
        closeIconBtn.type = 'button';
        closeIconBtn.className = 'menu_button regex-ai-fix__icon-btn regex-ai-fix__close-btn';
        closeIconBtn.title = t`Close`;
        closeIconBtn.setAttribute('aria-label', t`Close`);
        closeIconBtn.innerHTML = '<i class="fa-solid fa-xmark fa-fw" aria-hidden="true"></i>';
        closeIconBtn.addEventListener('click', () => onClosePanel());
        header.appendChild(closeIconBtn);
    }

    root.appendChild(header);

    // === Collapsible Help Block ===
    const helpBox = document.createElement('div');
    helpBox.className = 'regex-ai-fix__help-popover displayNone';
    helpBox.textContent = t`AI analyzes the slow regex and real input samples, then verifies the candidate in an isolated Web Worker and compares outputs against the original regex in the background without freezing the UI. You can stop any long-running check at any time and keep a disabled backup copy of the original script when applying.`;
    root.appendChild(helpBox);

    helpBtn.addEventListener('click', () => {
        helpVisible = !helpVisible;
        helpBox.classList.toggle('displayNone', !helpVisible);
        helpBtn.classList.toggle('is-active', helpVisible);
    });

    // === Compact Options Bar ===
    const optionsRow = document.createElement('div');
    optionsRow.className = 'regex-ai-fix__options';

    const includeChatLabel = document.createElement('label');
    includeChatLabel.className = 'checkbox_label regex-ai-fix__option-toggle';
    const includeChatCheckbox = document.createElement('input');
    includeChatCheckbox.type = 'checkbox';
    includeChatCheckbox.checked = true;
    includeChatCheckbox.className = 'regex-ai-fix__include-chat-checkbox';
    const includeChatSpan = document.createElement('span');
    includeChatSpan.textContent = t`Include recent chat samples`;
    includeChatLabel.appendChild(includeChatCheckbox);
    includeChatLabel.appendChild(includeChatSpan);
    optionsRow.appendChild(includeChatLabel);

    const backupLabel = document.createElement('label');
    backupLabel.className = 'checkbox_label regex-ai-fix__option-toggle';
    const backupCheckbox = document.createElement('input');
    backupCheckbox.type = 'checkbox';
    backupCheckbox.checked = true;
    backupCheckbox.className = 'regex-ai-fix__backup-checkbox';
    const backupSpan = document.createElement('span');
    backupSpan.textContent = t`Keep disabled backup copy`;
    backupLabel.appendChild(backupCheckbox);
    backupLabel.appendChild(backupSpan);
    if (readOnly || scriptType === SCRIPT_TYPE_UNKNOWN) {
        backupLabel.classList.add('displayNone');
    }
    optionsRow.appendChild(backupLabel);

    root.appendChild(optionsRow);

    // === Body ===
    const body = document.createElement('div');
    body.className = 'regex-ai-fix__body';
    root.appendChild(body);

    // === Footer Actions ===
    const copyBtnWrap = document.createElement('span');
    copyBtnWrap.className = 'regex-ai-fix__btn-wrap regex-ai-fix__btn-wrap--primary displayNone';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-copy regex-ai-fix__btn-copy-primary displayNone';
    copyBtn.innerHTML = `<i class="fa-solid fa-copy fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Copy fixed regex`)}</span>`;
    copyBtnWrap.appendChild(copyBtn);

    const fillEditorBtn = document.createElement('button');
    fillEditorBtn.type = 'button';
    fillEditorBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-secondary displayNone';
    fillEditorBtn.innerHTML = `<i class="fa-solid fa-pen-to-square fa-fw" aria-hidden="true"></i><span>${escapeTextNode(mode === 'editor' ? t`Fill into editor` : t`Send to editor`)}</span>`;

    const applyBtnWrap = document.createElement('span');
    applyBtnWrap.className = 'regex-ai-fix__btn-wrap regex-ai-fix__btn-wrap--primary displayNone';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-primary displayNone';
    applyBtn.innerHTML = `<i class="fa-solid fa-check fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Apply & reload`)}</span>`;
    applyBtnWrap.appendChild(applyBtn);

    if (hasExternalFooter) {
        footerContainer.innerHTML = '';
        footerContainer.appendChild(fillEditorBtn);
        footerContainer.appendChild(copyBtnWrap);
        footerContainer.appendChild(applyBtnWrap);
    } else {
        const footer = document.createElement('div');
        footer.className = 'regex-ai-fix__footer';

        const footerRight = document.createElement('div');
        footerRight.className = 'regex-ai-fix__footer-right';
        footerRight.appendChild(copyBtnWrap);
        footerRight.appendChild(fillEditorBtn);
        footerRight.appendChild(applyBtnWrap);

        footer.appendChild(footerRight);
        root.appendChild(footer);
    }

    container.innerHTML = '';
    container.appendChild(root);

    const isCandidateAlreadyApplied = (candidate) => {
        if (!candidate || !appliedCandidate) {
            return false;
        }
        const sameCandidate = String(appliedCandidate.findRegex ?? '') === String(candidate.findRegex ?? '')
            && String(appliedCandidate.replaceString ?? '') === String(candidate.replaceString ?? '');
        if (!sameCandidate) {
            return false;
        }
        const currentScript = getScript();
        if (!currentScript) {
            return false;
        }
        return String(currentScript.findRegex ?? '') === String(candidate.findRegex ?? '')
            && String(currentScript.replaceString ?? '') === String(candidate.replaceString ?? '');
    };

    const syncApplyButtonState = () => {
        const result = latestResult;
        const hasCandidate = Boolean(result?.candidate?.findRegex);

        if (readOnly) {
            applyBtnWrap.classList.add('displayNone');
            applyBtnWrap.classList.remove('is-disabled');
            applyBtnWrap.title = '';
            applyBtn.classList.add('displayNone');

            const showCopy = hasExternalFooter ? true : hasCandidate;
            const copyDisabled = !hasCandidate || isRunning;
            copyBtnWrap.classList.toggle('displayNone', !showCopy);
            copyBtn.classList.toggle('displayNone', !showCopy);
            copyBtn.disabled = copyDisabled;
            copyBtn.setAttribute('aria-disabled', String(copyDisabled));
            copyBtnWrap.classList.toggle('is-disabled', copyDisabled);

            let copyTooltip = '';
            if (copyDisabled) {
                copyTooltip = isRunning
                    ? t`Waiting for AI diagnosis and sandbox verification…`
                    : t`Run AI diagnosis to generate a fixed regex before copying.`;
            }
            copyBtn.title = copyTooltip;
            copyBtnWrap.title = copyTooltip;
            return;
        }

        copyBtnWrap.classList.add('displayNone');
        copyBtnWrap.classList.remove('is-disabled');
        copyBtnWrap.title = '';
        copyBtn.classList.add('displayNone');

        const currentScript = getScript();
        const canPersistScope = Boolean(currentScript?.id) && scriptType !== SCRIPT_TYPE_UNKNOWN;
        backupLabel.classList.toggle('displayNone', !canPersistScope);

        const showApply = canPersistScope && (hasExternalFooter || hasCandidate);
        applyBtnWrap.classList.toggle('displayNone', !showApply);
        applyBtn.classList.toggle('displayNone', !showApply);

        const candidateInvalid = result?.candidateResult && !result.candidateResult.ok;
        const candidateStillSlow = result?.candidateResult?.status === 'slow';
        const alreadyApplied = hasCandidate && isCandidateAlreadyApplied(result.candidate);
        const disabled = !hasCandidate || isRunning || isApplying || candidateInvalid || candidateStillSlow || alreadyApplied;

        applyBtn.disabled = disabled;
        applyBtn.setAttribute('aria-disabled', String(disabled));
        applyBtnWrap.classList.toggle('is-disabled', disabled);

        let tooltip = '';
        if (isRunning) {
            tooltip = t`Waiting for AI diagnosis and sandbox verification…`;
        } else if (candidateInvalid || candidateStillSlow) {
            tooltip = t`Sandbox verification failed. Re-diagnose or send to editor to adjust manually.`;
        } else if (alreadyApplied) {
            tooltip = t`This fix is already applied. Edit the pattern or re-diagnose to apply again.`;
        } else if (!hasCandidate) {
            tooltip = t`Run AI diagnosis to generate a verified fix before applying.`;
        }
        applyBtn.title = tooltip;
        applyBtnWrap.title = tooltip;
    };

    const setActionButtonsState = (result) => {
        latestResult = result;
        const hasCandidate = Boolean(result?.candidate?.findRegex);

        if (readOnly) {
            fillEditorBtn.classList.add('displayNone');
            syncApplyButtonState();
            return;
        }

        fillEditorBtn.classList.toggle('displayNone', !hasCandidate || typeof onFillEditor !== 'function');
        syncApplyButtonState();
    };

    const renderLoading = (stageText, detailText = '', { showStopwatch = true, cancelLabel = t`Cancel` } = {}) => {
        clearLoadingTimer();
        body.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'regex-ai-fix__loading';

        const row = document.createElement('div');
        row.className = 'regex-ai-fix__loading-row';

        const spinner = document.createElement('i');
        spinner.className = 'fa-solid fa-spinner fa-spin fa-fw';
        spinner.setAttribute('aria-hidden', 'true');
        row.appendChild(spinner);

        const label = document.createElement('span');
        label.className = 'regex-ai-fix__loading-text';
        label.textContent = stageText;
        row.appendChild(label);

        let stopwatchEl = null;
        if (showStopwatch) {
            stopwatchEl = document.createElement('span');
            stopwatchEl.className = 'regex-ai-fix__stopwatch';
            stopwatchEl.textContent = '0.0s';
            row.appendChild(stopwatchEl);
            const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
            loadingTimerId = setInterval(() => {
                if (!stopwatchEl || isDestroyed) {
                    clearLoadingTimer();
                    return;
                }
                const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                stopwatchEl.textContent = formatLiveStopwatch(now - startedAt);
            }, 100);
        }

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'menu_button regex-ai-fix__btn-compact';
        cancelBtn.textContent = cancelLabel;
        cancelBtn.addEventListener('click', () => {
            abortController?.abort();
        });
        row.appendChild(cancelBtn);

        box.appendChild(row);
        const sub = document.createElement('div');
        sub.className = `regex-ai-fix__loading-sub${detailText ? '' : ' displayNone'}`;
        sub.textContent = detailText;
        box.appendChild(sub);

        body.appendChild(box);
        return {
            updateDetail(nextDetail) {
                sub.textContent = nextDetail || '';
                sub.classList.toggle('displayNone', !nextDetail);
            },
        };
    };

    const renderError = (message) => {
        clearLoadingTimer();
        renderRegexAiFixErrorState(body, message);
    };

    /**
     * Renders the diagnosis result and wires live-updatable slots for the
     * asynchronous background baseline comparison Worker.
     */
    const renderDiagnosisResult = ({ originalScript, candidate, candidateResult, reportedPeakMs, retried }) => {
        clearLoadingTimer();
        body.innerHTML = '';

        const metricsRow = document.createElement('div');
        metricsRow.className = 'regex-ai-fix__metrics';

        const speedChip = document.createElement('div');
        const baselineChip = document.createElement('div');
        const stopBaselineBtn = document.createElement('button');
        stopBaselineBtn.type = 'button';
        stopBaselineBtn.className = 'menu_button regex-ai-fix__btn-compact regex-ai-fix__stop-baseline-btn displayNone';
        stopBaselineBtn.textContent = t`Stop baseline`;
        stopBaselineBtn.addEventListener('click', () => {
            stopBaseline();
        });

        metricsRow.appendChild(speedChip);
        metricsRow.appendChild(baselineChip);
        metricsRow.appendChild(stopBaselineBtn);

        if (retried) {
            const retryChip = document.createElement('div');
            const retryFailed = !candidateResult.ok || candidateResult.status === 'slow';
            retryChip.className = `regex-ai-fix__metric-chip ${retryFailed ? 'is-warn' : 'is-neutral'}`;
            retryChip.textContent = retryFailed
                ? t`Auto-retried (still failed)`
                : t`Auto-retried`;
            metricsRow.appendChild(retryChip);
        }

        if (candidateResult.hasReplaceMacros) {
            const macroChip = document.createElement('div');
            macroChip.className = 'regex-ai-fix__metric-chip is-neutral';
            macroChip.textContent = t`Replace macros skipped in sandbox`;
            metricsRow.appendChild(macroChip);
        }

        if (readOnly) {
            const roChip = document.createElement('div');
            roChip.className = 'regex-ai-fix__metric-chip is-warn';
            roChip.textContent = t`Read-only plugin script`;
            metricsRow.appendChild(roChip);
        }

        body.appendChild(metricsRow);

        // Diagnosis card
        if (candidate.diagnosis || candidate.notes.length > 0) {
            const summaryCard = document.createElement('div');
            summaryCard.className = 'regex-ai-fix__diagnosis-card';

            if (candidate.diagnosis) {
                const diagPara = document.createElement('p');
                diagPara.className = 'regex-ai-fix__diagnosis-text';
                diagPara.textContent = candidate.diagnosis;
                summaryCard.appendChild(diagPara);
            }

            if (candidate.notes.length > 0) {
                const notesList = document.createElement('ul');
                notesList.className = 'regex-ai-fix__notes';
                for (const note of candidate.notes) {
                    const li = document.createElement('li');
                    li.textContent = note;
                    notesList.appendChild(li);
                }
                summaryCard.appendChild(notesList);
            }

            body.appendChild(summaryCard);
        }

        // Find Regex diff
        const findDiffBlock = document.createElement('div');
        findDiffBlock.className = 'regex-ai-fix__diff-section';

        const findLabel = document.createElement('div');
        findLabel.className = 'regex-ai-fix__section-label';
        findLabel.textContent = t`Find Regex`;
        findDiffBlock.appendChild(findLabel);

        const findDiffEl = renderInlineTextDiffElement(
            String(originalScript.findRegex || ''),
            String(candidate.findRegex || ''),
            {
                fileLabel: t`Find Regex`,
                i18n: diffI18n,
                expandAffordance: false,
                forceOpen: true,
            },
        );
        if (findDiffEl) {
            findDiffBlock.appendChild(findDiffEl);
        }
        body.appendChild(findDiffBlock);

        // Replace String diff (when modified)
        const origReplace = String(originalScript.replaceString ?? '');
        const nextReplace = String(candidate.replaceString ?? '');
        if (origReplace !== nextReplace) {
            const replaceBlock = document.createElement('div');
            replaceBlock.className = 'regex-ai-fix__diff-section';

            const replaceLabel = document.createElement('div');
            replaceLabel.className = 'regex-ai-fix__section-label';
            replaceLabel.textContent = t`Replace With`;
            replaceBlock.appendChild(replaceLabel);

            const replaceDiffEl = renderInlineTextDiffElement(origReplace, nextReplace, {
                fileLabel: t`Replace With`,
                i18n: diffI18n,
                expandAffordance: false,
                forceOpen: false,
            });
            if (replaceDiffEl) {
                replaceBlock.appendChild(replaceDiffEl);
            }
            body.appendChild(replaceBlock);
        }

        // Sample output differences container (populated asynchronously by baseline comparison)
        const sampleDiffsSlot = document.createElement('div');
        sampleDiffsSlot.className = 'regex-ai-fix__sample-diffs-slot displayNone';
        body.appendChild(sampleDiffsSlot);

        const renderSampleDiffs = (diffSamples) => {
            sampleDiffsSlot.innerHTML = '';
            if (!Array.isArray(diffSamples) || diffSamples.length === 0) {
                sampleDiffsSlot.classList.add('displayNone');
                return;
            }
            sampleDiffsSlot.classList.remove('displayNone');

            const diffsDetails = document.createElement('details');
            diffsDetails.className = 'regex-ai-fix__sample-diffs';

            const diffsSummary = document.createElement('summary');
            diffsSummary.textContent = t`Sample output differences (${diffSamples.length})`;
            diffsDetails.appendChild(diffsSummary);

            const diffsList = document.createElement('div');
            diffsList.className = 'regex-ai-fix__sample-diffs-list';

            for (const diffItem of diffSamples) {
                const itemWrap = document.createElement('div');
                itemWrap.className = 'regex-ai-fix__sample-diff-item';

                const itemHeader = document.createElement('div');
                itemHeader.className = 'regex-ai-fix__sample-diff-title';
                itemHeader.textContent = diffItem.label;
                itemWrap.appendChild(itemHeader);

                const itemDiffEl = renderInlineTextDiffElement(diffItem.oldOutput, diffItem.newOutput, {
                    fileLabel: diffItem.label,
                    i18n: diffI18n,
                    expandAffordance: false,
                    forceOpen: false,
                });
                if (itemDiffEl) {
                    itemWrap.appendChild(itemDiffEl);
                }
                diffsList.appendChild(itemWrap);
            }

            diffsDetails.appendChild(diffsList);
            sampleDiffsSlot.appendChild(diffsDetails);
        };

        const updateSpeedChip = (baselineMs, { baselineStopped = false } = {}) => {
            const newMs = candidateResult.candidatePeakMs;
            if (!candidateResult.ok) {
                speedChip.className = 'regex-ai-fix__metric-chip is-bad';
                speedChip.textContent = candidateResult.failKind === 'syntax_error'
                    ? t`Syntax error`
                    : t`Verification failed`;
                return;
            }
            const isSlow = candidateResult.status === 'slow';
            speedChip.className = `regex-ai-fix__metric-chip ${isSlow ? 'is-bad' : 'is-good'}`;
            const oldMs = Number.isFinite(baselineMs) && baselineMs > 0
                ? baselineMs
                : (reportedPeakMs > 0 ? reportedPeakMs : null);
            if (oldMs && oldMs > 0) {
                const prefix = baselineStopped ? '>' : '';
                const speedup = newMs > 0 ? Math.round(oldMs / Math.max(0.1, newMs)) : 0;
                const ratioLabel = !baselineStopped && !isSlow && speedup >= 2 ? ` (${speedup}x)` : '';
                speedChip.textContent = `${prefix}${formatElapsedMs(oldMs)} → ${formatElapsedMs(newMs)}${ratioLabel}`;
            } else {
                speedChip.textContent = `${t`Candidate`}: ${formatElapsedMs(newMs)}`;
            }
        };

        const updateBaselineState = (state) => {
            if (!candidateResult.ok) {
                stopBaselineBtn.classList.add('displayNone');
                baselineChip.className = 'regex-ai-fix__metric-chip is-bad';
                baselineChip.textContent = localizeSandboxError(
                    candidateResult.errorCode,
                    candidateResult.errorFlags,
                    candidateResult.failReason,
                );
                updateSpeedChip(null);
                return;
            }

            if (candidateResult.status === 'slow') {
                stopBaselineBtn.classList.add('displayNone');
                baselineChip.className = 'regex-ai-fix__metric-chip is-bad';
                baselineChip.textContent = t`Candidate still slow (${formatElapsedMs(candidateResult.candidatePeakMs)} >= ${REGEX_HARD_THRESHOLD_MS}ms)`;
                updateSpeedChip(reportedPeakMs);
                return;
            }

            if (!state) {
                stopBaselineBtn.classList.add('displayNone');
                baselineChip.className = 'regex-ai-fix__metric-chip is-neutral';
                baselineChip.textContent = t`Baseline comparison pending`;
                updateSpeedChip(reportedPeakMs);
                return;
            }

            if (state.status === 'running') {
                stopBaselineBtn.classList.remove('displayNone');
                baselineChip.className = 'regex-ai-fix__metric-chip is-neutral';
                const elapsedLabel = formatLiveStopwatch(state.liveElapsedMs || 0);
                baselineChip.textContent = t`Comparing baseline (${state.comparedSamples}/${state.totalSamples} · ${elapsedLabel})`;
                updateSpeedChip(Math.max(reportedPeakMs || 0, state.baselinePeakMs || 0, state.liveElapsedMs || 0), {
                    baselineStopped: false,
                });
                renderSampleDiffs(state.diffSamples);
                return;
            }

            stopBaselineBtn.classList.add('displayNone');

            if (state.status === 'done') {
                updateSpeedChip(state.baselinePeakMs);
                renderSampleDiffs(state.diffSamples);
                if (state.comparedSamples === 0) {
                    baselineChip.className = 'regex-ai-fix__metric-chip is-neutral';
                    baselineChip.textContent = t`No baseline samples compared`;
                } else if (state.diffSamples.length === 0) {
                    baselineChip.className = 'regex-ai-fix__metric-chip is-good';
                    baselineChip.textContent = t`Regression matched (${state.matchedSamples}/${state.comparedSamples})`;
                } else {
                    baselineChip.className = 'regex-ai-fix__metric-chip is-warn';
                    baselineChip.textContent = t`Output diffs (${state.matchedSamples}/${state.comparedSamples})`;
                }
                return;
            }

            if (state.status === 'stopped') {
                const peakForDisplay = Math.max(reportedPeakMs || 0, state.baselinePeakMs || 0, state.stoppedSampleElapsedMs || 0);
                updateSpeedChip(peakForDisplay, { baselineStopped: true });
                renderSampleDiffs(state.diffSamples);
                if (state.comparedSamples > 0) {
                    baselineChip.className = state.diffSamples.length > 0
                        ? 'regex-ai-fix__metric-chip is-warn'
                        : 'regex-ai-fix__metric-chip is-neutral';
                    baselineChip.textContent = t`Baseline stopped (${state.matchedSamples}/${state.comparedSamples} matched)`;
                } else {
                    baselineChip.className = 'regex-ai-fix__metric-chip is-warn';
                    const stoppedLabel = formatElapsedMs(state.stoppedSampleElapsedMs || peakForDisplay);
                    baselineChip.textContent = t`Baseline stopped at ${stoppedLabel}`;
                }
                return;
            }

            if (state.status === 'invalid_original') {
                updateSpeedChip(reportedPeakMs);
                baselineChip.className = 'regex-ai-fix__metric-chip is-neutral';
                baselineChip.textContent = t`Original pattern invalid, baseline skipped`;
                return;
            }

            updateSpeedChip(reportedPeakMs);
            baselineChip.className = 'regex-ai-fix__metric-chip is-warn';
            baselineChip.textContent = localizeSandboxError(state.errorCode, '', state.error);
        };

        updateBaselineState(null);
        return { updateBaselineState };
    };

    const runDiagnosis = async () => {
        if (isDestroyed) {
            return;
        }
        const myRunId = ++activeRunId;
        const isCurrentRun = () => !isDestroyed && myRunId === activeRunId;

        if (isRunning) {
            abortController?.abort();
        }
        stopBaseline();
        appliedCandidate = null;

        const profileRefresh = populateProfileSelect(profileSelect, { preferCurrentValue: true });
        profileSelect.title = profileRefresh.loadError || '';
        if (profileRefresh.fellBackToMainApi) {
            saveAiFixProfileId('');
            if (typeof toastr !== 'undefined') {
                toastr.info(t`Selected connection profile was removed. Switched to Current Main API.`);
            }
        }

        const originalScript = getScript();
        if (!originalScript || !String(originalScript.findRegex || '').trim()) {
            isRunning = false;
            retryBtn.disabled = false;
            abortController = null;
            setActionButtonsState(null);
            renderError(t`Find Regex is empty, nothing to diagnose.`);
            return;
        }

        isRunning = true;
        retryBtn.disabled = true;
        setActionButtonsState(null);

        const includeChatSamples = includeChatCheckbox.checked;
        const regressionSamples = collectRegressionSamples({
            triggerSample,
            includeChatSamples,
        });
        const promptSamples = selectPromptSamples(regressionSamples);
        const scopeLabel = formatScopeLabel(scriptType, readOnly, runtimeOwner);
        const originalSyntax = parseRegexLiteral(originalScript.findRegex);
        const reportedPeakMs = Number(stats?.peakMs) || 0;

        const controller = new AbortController();
        abortController = controller;
        const { signal } = controller;

        try {
            let attempt = 0;
            let retryFeedback = null;
            let finalCandidate = null;
            let finalCandidateResult = null;

            while (attempt < 2) {
                if (!isCurrentRun()) {
                    return;
                }
                attempt += 1;
                const isRetry = attempt > 1;
                renderLoading(
                    isRetry ? t`Auto-retrying with sandbox feedback…` : t`Diagnosing regex with AI…`,
                    isRetry ? retryFeedback?.split('\n')[2] || '' : '',
                );

                const messages = buildDiagnosisMessages({
                    script: originalScript,
                    scopeLabel,
                    syntaxError: originalSyntax.regex ? null : originalSyntax.error,
                    stats,
                    promptSamples,
                    retryFeedback,
                });

                const rawResponse = await requestDiagnosisFn({
                    profileId: profileSelect.value,
                    messages,
                    signal,
                });

                if (!isCurrentRun()) {
                    return;
                }
                if (signal.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }

                let candidate;
                try {
                    candidate = parseAiFixResponse(rawResponse, originalScript.replaceString);
                } catch (parseError) {
                    if (attempt < 2) {
                        retryFeedback = `JSON format error: ${parseError instanceof Error ? parseError.message : String(parseError)}. Return strictly one JSON object.`;
                        continue;
                    }
                    throw parseError;
                }

                const sandboxLoading = renderLoading(
                    t`Testing candidate in isolated sandbox…`,
                    t`Running syntax check and measuring real sample execution`,
                    { cancelLabel: t`Stop` },
                );

                const candidateResult = await runCandidateFn({
                    originalScript,
                    candidate,
                    samples: regressionSamples,
                    signal,
                    onSampleProgress: ({ index, total, label }) => {
                        if (isCurrentRun()) {
                            sandboxLoading.updateDetail(t`Testing sample ${index + 1}/${total}: ${label}`);
                        }
                    },
                });

                if (!isCurrentRun()) {
                    return;
                }

                finalCandidate = candidate;
                finalCandidateResult = candidateResult;

                if (candidateResult.ok && candidateResult.status === 'ok') {
                    break;
                }

                if (attempt < 2) {
                    retryFeedback = buildRetryFeedback(candidateResult, candidate);
                }
            }

            if (!isCurrentRun()) {
                return;
            }
            if (!finalCandidate || !finalCandidateResult) {
                throw new Error(t`AI diagnosis did not produce a usable candidate.`);
            }

            const view = renderDiagnosisResult({
                originalScript,
                candidate: finalCandidate,
                candidateResult: finalCandidateResult,
                reportedPeakMs,
                retried: attempt > 1,
            });
            setActionButtonsState({ candidate: finalCandidate, candidateResult: finalCandidateResult });

            // Launch non-blocking background baseline comparison when candidate passes
            if (finalCandidateResult.ok && finalCandidateResult.status === 'ok') {
                const baseController = new AbortController();
                baselineAbortController = baseController;
                let sampleStartAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
                let lastBaselineProgress = {
                    status: 'running',
                    comparedSamples: 0,
                    matchedSamples: 0,
                    totalSamples: finalCandidateResult.totalSamples,
                    baselinePeakMs: reportedPeakMs > 0 ? reportedPeakMs : null,
                    diffSamples: [],
                    liveElapsedMs: 0,
                };
                view.updateBaselineState(lastBaselineProgress);

                clearBaselineTimer();
                baselineTimerId = setInterval(() => {
                    if (!isCurrentRun() || baseController.signal.aborted) {
                        clearBaselineTimer();
                        return;
                    }
                    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                    view.updateBaselineState({
                        ...lastBaselineProgress,
                        liveElapsedMs: now - sampleStartAt,
                    });
                }, 100);

                void runBaselineFn({
                    originalScript,
                    candidateOutputs: finalCandidateResult.candidateOutputs,
                    samples: regressionSamples,
                    reportedPeakMs,
                    signal: baseController.signal,
                    onProgress: (progress) => {
                        if (!isCurrentRun()) {
                            return;
                        }
                        sampleStartAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
                        lastBaselineProgress = {
                            ...progress,
                            liveElapsedMs: 0,
                        };
                        view.updateBaselineState(lastBaselineProgress);
                    },
                }).then((baselineOutcome) => {
                    clearBaselineTimer();
                    if (baselineAbortController === baseController) {
                        baselineAbortController = null;
                    }
                    if (!isCurrentRun()) {
                        return;
                    }
                    view.updateBaselineState(baselineOutcome);
                }).catch((error) => {
                    clearBaselineTimer();
                    if (baselineAbortController === baseController) {
                        baselineAbortController = null;
                    }
                    if (!isCurrentRun()) {
                        return;
                    }
                    console.error('[Regex AI Fixer] Baseline comparison failed', error);
                    view.updateBaselineState({
                        status: 'error',
                        errorCode: 'runtime_error',
                        error: extractErrorMessage(error),
                    });
                });
            }
        } catch (error) {
            if (!isCurrentRun()) {
                return;
            }
            if (error?.name === 'AbortError' || error?.cause?.name === 'AbortError' || signal.aborted) {
                renderError(t`Diagnosis cancelled.`);
            } else {
                console.error('[Regex AI Fixer] Diagnosis failed', error);
                const message = localizeDiagnosisError(error);
                renderError(t`AI diagnosis failed: ${message}`);
            }
            setActionButtonsState(null);
        } finally {
            clearLoadingTimer();
            if (myRunId === activeRunId) {
                isRunning = false;
                retryBtn.disabled = false;
                abortController = null;
                syncApplyButtonState();
            }
        }
    };

    retryBtn.addEventListener('click', () => {
        void runDiagnosis();
    });

    copyBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate?.findRegex) {
            return;
        }
        try {
            await navigator.clipboard.writeText(latestResult.candidate.findRegex);
            if (typeof toastr !== 'undefined') {
                toastr.success(t`Fixed regex copied to clipboard.`);
            }
        } catch {
            if (typeof toastr !== 'undefined') {
                toastr.error(t`Failed to copy to clipboard.`);
            }
        }
    });

    fillEditorBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate || typeof onFillEditor !== 'function') {
            return;
        }
        stopBaseline();
        fillEditorBtn.disabled = true;
        try {
            await onFillEditor({
                findRegex: latestResult.candidate.findRegex,
                replaceString: latestResult.candidate.replaceString,
            });
        } finally {
            fillEditorBtn.disabled = false;
        }
    });

    applyBtn.addEventListener('click', async () => {
        if (!latestResult?.candidate || readOnly || isApplying) {
            return;
        }
        const candidateToApply = latestResult.candidate;
        if (isCandidateAlreadyApplied(candidateToApply)) {
            syncApplyButtonState();
            return;
        }
        const script = getScript();
        if (!script?.id) {
            return;
        }
        stopBaseline();
        isApplying = true;
        syncApplyButtonState();
        try {
            const { backupScript, updatedScript } = await applyPatchFn({
                scriptId: script.id,
                scriptType,
                target,
                findRegex: candidateToApply.findRegex,
                replaceString: candidateToApply.replaceString,
                clearAllowSlow: true,
                createDisabledBackup: backupCheckbox.checked,
            });
            appliedCandidate = {
                findRegex: candidateToApply.findRegex,
                replaceString: candidateToApply.replaceString,
            };
            if (typeof onApplySaved === 'function') {
                await onApplySaved({
                    findRegex: candidateToApply.findRegex,
                    replaceString: candidateToApply.replaceString,
                    backupScript,
                    updatedScript,
                });
            }
        } catch (error) {
            console.error('[Regex AI Fixer] Failed to apply fix', error);
            if (typeof toastr !== 'undefined') {
                toastr.error(t`Failed to save fixed regex script.`);
            }
        } finally {
            isApplying = false;
            syncApplyButtonState();
        }
    });

    setActionButtonsState(null);

    if (autoStart) {
        void runDiagnosis();
    } else {
        const emptyHint = document.createElement('div');
        emptyHint.className = 'regex-ai-fix__idle';
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'menu_button menu_button_icon regex-ai-fix__btn-primary';
        startBtn.innerHTML = `<i class="fa-solid fa-wand-magic-sparkles fa-fw" aria-hidden="true"></i><span>${escapeTextNode(t`Start AI diagnosis`)}</span>`;
        startBtn.addEventListener('click', () => void runDiagnosis());
        emptyHint.appendChild(startBtn);
        body.appendChild(emptyHint);
    }

    return {
        runDiagnosis,
        refreshActionState: syncApplyButtonState,
        stopBaseline,
        destroy() {
            isDestroyed = true;
            activeRunId += 1;
            clearLoadingTimer();
            stopBaseline();
            abortController?.abort();
            abortController = null;
            isRunning = false;
            if (hasExternalFooter) {
                footerContainer.innerHTML = '';
            }
        },
    };
}
