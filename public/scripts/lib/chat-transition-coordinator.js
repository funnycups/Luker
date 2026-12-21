// SPDX-License-Identifier: AGPL-3.0-or-later

import {
    buildChatSwitchBlockingReasons,
    cancelChatSwitchActivities,
    createChatSwitchConfirmRunner,
    getChatSwitchBlockingLabels,
    hasActiveSource,
    hasChatSwitchGuard,
    resolveRequestActivityLeaseOptions,
    withActivityLease,
} from '../activity-guard.js';

/**
 * Pure coordinator for chat transition epochs, chat-switch confirmation dialogs,
 * core generation lease lifecycles, and generateRaw activity lease wrapping.
 */
export function createChatTransitionCoordinator({
    isGenerating,
    hasActiveMessageEdit,
    getStreamingProcessor,
    clearStreamingProcessorIfSame,
    stopGeneration,
    confirmPopup,
    escapeHtml,
    t,
    translate,
    negativePopupResult = 0,
    watchChatOpens = undefined,
    setChatLoading = undefined,
    activityGuard = {
        getChatSwitchBlockingLabels,
        hasChatSwitchGuard,
        hasActiveSource,
        cancelChatSwitchActivities,
        withActivityLease,
    },
}) {
    let chatTransitionInProgress = false;
    let chatTransitionEpoch = 0;
    let soloChatLoadSequence = 0;

    function getChatTransitionEpoch() {
        return chatTransitionEpoch;
    }

    function bumpChatTransitionEpoch() {
        chatTransitionEpoch += 1;
        return chatTransitionEpoch;
    }

    function beginChatTransition() {
        chatTransitionInProgress = true;
        bumpChatTransitionEpoch();
    }

    function ensureChatTransition() {
        if (!chatTransitionInProgress) {
            beginChatTransition();
        }
        return chatTransitionEpoch;
    }

    function endChatTransition(expectedEpoch = undefined) {
        if (expectedEpoch !== undefined && expectedEpoch !== chatTransitionEpoch) {
            return false;
        }
        chatTransitionInProgress = false;
        return true;
    }

    function isChatTransitionInProgress() {
        return chatTransitionInProgress;
    }

    function beginSoloChatLoad(isTargetCurrent = () => true) {
        const loadSequence = ++soloChatLoadSequence;
        const loadEpoch = chatTransitionEpoch;
        const ownsLoadEpoch = () => loadSequence === soloChatLoadSequence
            && chatTransitionEpoch === loadEpoch;
        const isCurrent = () => ownsLoadEpoch()
            && Boolean(isTargetCurrent());
        return {
            loadSequence,
            loadEpoch,
            isCurrent,
            endTransition: () => (ownsLoadEpoch() ? endChatTransition(loadEpoch) : false),
        };
    }

    const runChatSwitchConfirm = createChatSwitchConfirmRunner({
        getBlockingReasons: () => buildChatSwitchBlockingReasons({
            activityLabels: activityGuard.getChatSwitchBlockingLabels(),
            hasChatSwitchActivity: activityGuard.hasChatSwitchGuard(),
            activityFallbackLabel: t`Background task`,
            isGenerating: isGenerating(),
            hasGenerationLease: activityGuard.hasActiveSource('core:generation') || activityGuard.hasActiveSource('core:group-generation'),
            generationFallbackLabel: t`Message generation`,
            hasUnsavedEdit: hasActiveMessageEdit(),
            unsavedEditLabel: t`Unsaved message edit`,
        }),
        isGenerating,
        confirmDialog: async (reasons) => {
            const listHtml = reasons.map(reason => `<li>${escapeHtml(reason)}</li>`).join('');
            const html = `<p>${escapeHtml(t`Switching chats will interrupt the following in-progress work:`)}</p><ul>${listHtml}</ul>`;
            const result = await confirmPopup(t`Tasks still in progress`, html, {
                okButton: t`Switch anyway`,
                cancelButton: t`Cancel`,
                defaultResult: negativePopupResult,
            });
            return Boolean(result);
        },
        onEpochBump: () => {
            return bumpChatTransitionEpoch();
        },
        onStopGeneration: () => {
            const proc = getStreamingProcessor();
            stopGeneration();
            clearStreamingProcessorIfSame(proc);
        },
        onCancelActivities: () => {
            activityGuard.cancelChatSwitchActivities();
            const proc = getStreamingProcessor();
            if (proc?.abortController?.signal?.aborted) {
                clearStreamingProcessorIfSame(proc);
            }
        },
    });

    function confirmChatSwitchGuard({ skipConfirmation = false } = {}) {
        const isSuperseded = watchChatOpens?.();
        let bumpedEpoch = null;
        const promise = runChatSwitchConfirm({
            skipConfirmation,
            isSuperseded,
            onBumpedEpoch: (epoch) => {
                bumpedEpoch = epoch;
            },
        });
        promise.getBumpedEpoch = () => bumpedEpoch;
        promise.releaseBumpedEpoch = () => {
            if (bumpedEpoch !== null && endChatTransition(bumpedEpoch)) {
                setChatLoading?.(false);
                return true;
            }
            return false;
        };
        return promise;
    }

    /**
     * Executes a core generation task with the appropriate `core:generation` /
     * `core:generation-quiet` activity lease (bypassing leases for `dryRun`).
     */
    async function runWithGenerationLease({ type, dryRun = false, abortController }, fn) {
        if (dryRun) {
            return await fn();
        }
        return await activityGuard.withActivityLease({
            source: type === 'quiet' ? 'core:generation-quiet' : 'core:generation',
            label: type === 'quiet' ? t`Background generation` : t`Message generation`,
            scope: 'chat',
            guardUnload: true,
            guardChatSwitch: true,
            keepAlive: true,
            onCancel: () => {
                if (!abortController?.signal?.aborted) {
                    stopGeneration();
                }
            },
        }, fn);
    }

    /**
     * Executes a generateRawData request with its resolved `core:generate-raw`
     * ambient lease (or no lease when `activity === false`).
     */
    async function runWithGenerateRawLease(activity, fn) {
        const leaseOptions = resolveRequestActivityLeaseOptions(activity, 'core:generate-raw', {
            defaultLabel: translate('Background AI request'),
        });
        return leaseOptions ? await activityGuard.withActivityLease(leaseOptions, fn) : await fn();
    }

    return {
        getChatTransitionEpoch,
        bumpChatTransitionEpoch,
        beginChatTransition,
        ensureChatTransition,
        endChatTransition,
        isChatTransitionInProgress,
        beginSoloChatLoad,
        confirmChatSwitchGuard,
        runWithGenerationLease,
        runWithGenerateRawLease,
    };
}

/**
 * Fetches a solo character's full card data and its chat payload.
 *
 * When the shallow character already has a non-empty `chat` pointer, both
 * requests run in parallel because `unshallowCharacter` preserves that
 * pointer (`preserveChat: true`) and `/api/chats/get` only needs `avatar_url`
 * and `file_name`. Both promises are awaited before returning so downstream
 * rendering observes the full character object. When the pointer is empty,
 * unshallowing completes first to discover any card-persisted chat name.
 *
 * @template T
 * @param {object} options
 * @param {string} options.initialChat
 * @param {() => Promise<void>} options.unshallowCharacter
 * @param {() => string} options.resolveChatName
 * @param {(chatName: string) => void} options.onExpectedChatResolved
 * @param {(chatName: string) => Promise<T>} options.fetchChatData
 * @param {() => boolean} options.isCurrent
 * @returns {Promise<{ stale: true } | { stale: false, data: T }>}
 */
export async function loadSoloCharacterAndChat({
    initialChat,
    unshallowCharacter,
    resolveChatName,
    onExpectedChatResolved,
    fetchChatData,
    isCurrent,
}) {
    if (initialChat) {
        onExpectedChatResolved(initialChat);
        const unshallowPromise = unshallowCharacter();
        const chatDataPromise = fetchChatData(initialChat);
        // Prevent unhandled rejection when one branch rejects before Promise.all settles the sibling.
        unshallowPromise.catch(() => {});
        chatDataPromise.catch(() => {});
        const [, data] = await Promise.all([unshallowPromise, chatDataPromise]);
        if (!isCurrent()) {
            return { stale: true };
        }
        return { stale: false, data };
    }

    await unshallowCharacter();
    if (!isCurrent()) {
        return { stale: true };
    }

    const resolvedChat = resolveChatName();
    onExpectedChatResolved(resolvedChat);
    const data = await fetchChatData(resolvedChat);
    if (!isCurrent()) {
        return { stale: true };
    }
    return { stale: false, data };
}
