// SPDX-License-Identifier: AGPL-3.0-or-later

const SCOPED_KEEP_ALIVE_DEACTIVATE_GRACE_MS = 10000;
const IOS_STREAM_THROTTLE_MS = 800;
const PIP_REOPEN_SELECTOR = '#send_but, #mes_continue, #mes_impersonate, #option_regenerate, #option_continue, #option_impersonate, .swipe_right';

/**
 * Strips reasoning blocks, style/script blocks, remaining HTML, and light
 * Markdown syntax so lock-screen and Dynamic Island previews stay readable.
 * @param {unknown} rawText
 * @returns {string}
 */
export function cleanGenerationPreviewText(rawText) {
    return String(rawText ?? '')
        .replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<(?:think|thinking|reasoning)\b[^>]*>[\s\S]*$/i, ' ')
        .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<(?:style|script)\b[^>]*>[\s\S]*$/i, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_`#>~]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Pure controller for mobile keep-alive modes, PiP feed status, and restore banner.
 */
export function createMobileKeepAliveController({
    getPowerUser,
    getCharacters,
    getChat,
    getThisChid,
    getName2,
    getThumbnailUrl,
    eventSource,
    getEventTypes,
    saveSettingsDebounced,
    isMobile,
    shouldSendOnEnter,
    getActiveKeepAliveMode,
    getKeepAlivePlatform,
    hasNativeKeepAliveBridge,
    initKeepAlive,
    isKeepAliveSupported,
    isPipWindowOpen,
    onKeepAliveStateChanged,
    setKeepAliveMode,
    setPipPrimingEnabled,
    getPipViewStatus,
    updatePipView,
    setAndroidGenerationActive = () => false,
    updateIOSGenerationStatus = () => false,
    hasActiveSource,
    hasKeepAliveHold,
    subscribeActivityGuard,
    syncMobileKeepAliveCheckbox,
    t,
    now = () => Date.now(),
    getJQuery = () => globalThis.$,
    getDocument = () => globalThis.document,
    getToastr = () => globalThis.toastr,
}) {
    let scopedKeepAliveDeactivateTimer = null;
    let androidDeactivateTimer = null;
    let androidGenerationActive = false;
    let pipReopenBanner = null;
    let pipGenerationStopped = false;
    let iosGenerationStatus = 'idle';
    let iosGenerationCharacterName = '';
    let iosGenerationText = '';
    let iosGenerationStartedAt = 0;
    let iosReceivedReplyInTurn = false;
    let iosGenerationStopped = false;
    let iosStatusThrottleTimer = null;
    let iosLastStatusPushAt = 0;
    let initialized = false;

    function getScopedKeepAliveMode() {
        const power_user = getPowerUser();
        const platform = getKeepAlivePlatform();
        if (platform === 'web' && power_user.luker_mobile_keep_alive_web_audio_enabled) return 'audio';
        if (platform === 'harmony' && power_user.luker_mobile_keep_alive_harmony_enabled) return 'harmony';
        if (platform === 'ios' && power_user.luker_mobile_keep_alive_ios_enabled) return 'ios';
        return null;
    }

    function scopedKeepAliveShouldHold() {
        return hasKeepAliveHold();
    }

    function scopedKeepAliveActivationSync() {
        const mode = getScopedKeepAliveMode();
        if (!mode) return;
        if (scopedKeepAliveShouldHold()) {
            if (scopedKeepAliveDeactivateTimer) {
                clearTimeout(scopedKeepAliveDeactivateTimer);
                scopedKeepAliveDeactivateTimer = null;
            }
            if (getActiveKeepAliveMode() !== mode) {
                setKeepAliveMode(mode).catch((error) => {
                    console.warn(`[Luker] Failed to enter ${mode} keep-alive`, error);
                });
            } else if (mode === 'harmony' || mode === 'ios') {
                setKeepAliveMode(mode).catch((error) => {
                    console.warn(`[Luker] Failed to renew ${mode} keep-alive`, error);
                });
            }
        } else if (!scopedKeepAliveDeactivateTimer) {
            scopedKeepAliveDeactivateTimer = setTimeout(() => {
                scopedKeepAliveDeactivateTimer = null;
                if (scopedKeepAliveShouldHold()) return;
                const active = getActiveKeepAliveMode();
                if (active === 'audio' || active === 'harmony' || active === 'ios') {
                    setKeepAliveMode('off').catch((error) => {
                        console.warn(`[Luker] Failed to exit ${active} keep-alive`, error);
                    });
                }
            }, SCOPED_KEEP_ALIVE_DEACTIVATE_GRACE_MS);
        }
    }

    function isAndroidKeepAliveEnabled() {
        const power_user = getPowerUser();
        return getKeepAlivePlatform() === 'android' && !!power_user?.luker_mobile_keep_alive_android_enabled;
    }

    function clearAndroidDeactivateTimer() {
        if (androidDeactivateTimer) {
            clearTimeout(androidDeactivateTimer);
            androidDeactivateTimer = null;
        }
    }

    function syncAndroidGenerationKeepAlive() {
        if (!isAndroidKeepAliveEnabled()) {
            clearAndroidDeactivateTimer();
            if (androidGenerationActive) {
                androidGenerationActive = false;
                setAndroidGenerationActive(false);
            }
            return;
        }

        if (scopedKeepAliveShouldHold()) {
            clearAndroidDeactivateTimer();
            if (!androidGenerationActive) {
                androidGenerationActive = true;
                setAndroidGenerationActive(true);
            }
        } else if (androidGenerationActive && !androidDeactivateTimer) {
            androidDeactivateTimer = setTimeout(() => {
                androidDeactivateTimer = null;
                if (isAndroidKeepAliveEnabled() && scopedKeepAliveShouldHold()) return;
                if (androidGenerationActive) {
                    androidGenerationActive = false;
                    setAndroidGenerationActive(false);
                }
            }, SCOPED_KEEP_ALIVE_DEACTIVATE_GRACE_MS);
        }
    }

    function cancelScopedKeepAliveDeactivateTimer() {
        if (scopedKeepAliveDeactivateTimer) {
            clearTimeout(scopedKeepAliveDeactivateTimer);
            scopedKeepAliveDeactivateTimer = null;
        }
        clearAndroidDeactivateTimer();
        clearIOSStatusThrottleTimer();
    }

    function isIOSLiveActivityEnabled() {
        const power_user = getPowerUser();
        return getKeepAlivePlatform() === 'ios' && !!power_user?.luker_mobile_keep_alive_ios_enabled;
    }

    function clearIOSStatusThrottleTimer() {
        if (iosStatusThrottleTimer) {
            clearTimeout(iosStatusThrottleTimer);
            iosStatusThrottleTimer = null;
        }
    }

    function resolveCurrentCharacterName() {
        const this_chid = getThisChid();
        const characters = getCharacters();
        const character = this_chid !== undefined ? characters?.[this_chid] : null;
        return String(character?.name || getName2() || '').trim();
    }

    function buildIOSStatusPayload(status, rawText = iosGenerationText, characterName = iosGenerationCharacterName) {
        const cleaned = cleanGenerationPreviewText(rawText);
        return {
            status,
            characterName: String(characterName || '').trim(),
            charCount: cleaned.length,
            previewText: cleaned,
            startedAt: iosGenerationStartedAt > 0 ? iosGenerationStartedAt : 0,
        };
    }

    function pushIOSGenerationStatusNow(payload) {
        clearIOSStatusThrottleTimer();
        iosLastStatusPushAt = now();
        updateIOSGenerationStatus(payload);
    }

    function resetIOSLiveActivityState({ emitIdleIfActive = false } = {}) {
        clearIOSStatusThrottleTimer();
        const hadActiveState = iosGenerationStatus !== 'idle' || iosGenerationStartedAt > 0;
        iosGenerationStatus = 'idle';
        iosGenerationText = '';
        iosGenerationStartedAt = 0;
        iosGenerationStopped = false;
        iosReceivedReplyInTurn = false;
        iosLastStatusPushAt = 0;
        if (emitIdleIfActive && hadActiveState && getKeepAlivePlatform() === 'ios') {
            updateIOSGenerationStatus({
                status: 'idle',
                characterName: '',
                charCount: 0,
                previewText: '',
                startedAt: 0,
            });
        }
    }

    function syncIOSGenerationStatus() {
        if (!isIOSLiveActivityEnabled()) return;
        const currentNow = now();
        const elapsed = currentNow - iosLastStatusPushAt;
        if (iosLastStatusPushAt <= 0 || elapsed < 0 || elapsed >= IOS_STREAM_THROTTLE_MS) {
            pushIOSGenerationStatusNow(buildIOSStatusPayload('generating'));
            return;
        }
        if (iosStatusThrottleTimer) return;
        const waitMs = IOS_STREAM_THROTTLE_MS - elapsed;
        iosStatusThrottleTimer = setTimeout(() => {
            iosStatusThrottleTimer = null;
            if (!isIOSLiveActivityEnabled() || iosGenerationStatus !== 'generating' || iosGenerationStopped) return;
            pushIOSGenerationStatusNow(buildIOSStatusPayload('generating'));
        }, waitMs);
    }

    function reopenPipFromGesture() {
        const power_user = getPowerUser();
        if (getKeepAlivePlatform() !== 'web' || !power_user.luker_mobile_keep_alive_web_pip_enabled) return;
        if (isPipWindowOpen()) return;
        setKeepAliveMode('pip')
            .then(() => {
                syncMobileKeepAliveCheckbox();
                syncPipReopenBanner();
            })
            .catch((error) => {
                console.warn('[Luker] Failed to reopen PiP keep-alive', error);
            });
    }

    function reopenPipOnGenerationTap(event) {
        if (event.isTrusted === false) return;
        if (typeof Element === 'undefined' || !(event.target instanceof Element) || !event.target.closest(PIP_REOPEN_SELECTOR)) return;
        reopenPipFromGesture();
    }

    function reopenPipOnGenerationKey(event) {
        if (event.isTrusted === false || event.isComposing || event.key !== 'Enter') return;
        if (event.shiftKey || event.ctrlKey || event.altKey) return;
        if (typeof Element === 'undefined' || !(event.target instanceof Element) || !event.target.closest('#send_textarea')) return;
        if (!shouldSendOnEnter()) return;
        reopenPipFromGesture();
    }

    function ensurePipReopenBanner() {
        if (pipReopenBanner) return pipReopenBanner;
        const $ = getJQuery();
        pipReopenBanner = $('<button></button>')
            .attr({ id: 'luker_pip_reopen', type: 'button' })
            .addClass('menu_button')
            .text(t`Restore Picture-in-Picture`)
            .css({
                position: 'fixed',
                left: '50%',
                bottom: 'calc(88px + env(safe-area-inset-bottom, 0px))',
                transform: 'translateX(-50%)',
                zIndex: 40000,
                display: 'none',
            })
            .on('click', () => {
                setKeepAliveMode('pip')
                    .then(() => {
                        syncMobileKeepAliveCheckbox();
                        syncPipReopenBanner();
                    })
                    .catch((error) => {
                        console.warn('[Luker] Failed to restore PiP keep-alive', error);
                        getToastr()?.warning(t`Picture-in-Picture could not be restored. Tap the page and try again.`);
                    });
            });
        $('body').append(pipReopenBanner);
        return pipReopenBanner;
    }

    function syncPipReopenBanner() {
        const power_user = getPowerUser();
        const visibleGeneration = getPipViewStatus() === 'generating'
            || hasKeepAliveHold({
                excludeAmbient: true,
                excludeSources: ['core:generation', 'core:generation-quiet', 'core:group-generation'],
            });
        const shouldShow = getKeepAlivePlatform() === 'web'
            && !!power_user.luker_mobile_keep_alive_web_pip_enabled
            && visibleGeneration
            && !isPipWindowOpen();
        if (!shouldShow) {
            pipReopenBanner?.hide();
            return;
        }
        ensurePipReopenBanner().show();
    }

    function syncPipViewCharacter() {
        const this_chid = getThisChid();
        const characters = getCharacters();
        const character = this_chid !== undefined ? characters[this_chid] : null;
        updatePipView({
            name: character?.name || getName2() || '',
            avatarUrl: character?.avatar ? getThumbnailUrl('avatar', character.avatar) : '',
        });
    }

    function onActivityGuardChanged() {
        scopedKeepAliveActivationSync();
        syncAndroidGenerationKeepAlive();
        if (!hasActiveSource('core:generation') && !hasActiveSource('core:group-generation') && !pipGenerationStopped && getPipViewStatus() === 'generating') {
            updatePipView({ status: 'done' });
        }
        if (!isIOSLiveActivityEnabled()) {
            resetIOSLiveActivityState();
        } else if (!hasActiveSource('core:generation') && !hasActiveSource('core:group-generation') && iosGenerationStatus === 'generating') {
            if (iosGenerationStopped) {
                iosGenerationStatus = 'stopped';
                pushIOSGenerationStatusNow(buildIOSStatusPayload('stopped'));
            } else if (iosReceivedReplyInTurn) {
                iosGenerationStatus = 'done';
                pushIOSGenerationStatusNow(buildIOSStatusPayload('done'));
            } else {
                iosGenerationStatus = 'failed';
                pushIOSGenerationStatusNow(buildIOSStatusPayload('failed'));
            }
            iosGenerationStartedAt = 0;
        }
        syncPipReopenBanner();
    }

    function initPipViewFeed() {
        const event_types = getEventTypes();
        pipGenerationStopped = false;
        syncPipViewCharacter();
        eventSource.on(event_types.CHAT_CHANGED, () => {
            pipGenerationStopped = false;
            syncPipViewCharacter();
            updatePipView({ status: 'idle', text: '' });

            iosGenerationCharacterName = resolveCurrentCharacterName();
            resetIOSLiveActivityState();
            if (isIOSLiveActivityEnabled()) {
                pushIOSGenerationStatusNow(buildIOSStatusPayload('idle', '', iosGenerationCharacterName));
            }
            syncPipReopenBanner();
        });
        eventSource.on(event_types.GENERATION_AFTER_COMMANDS, (type, _params, dryRun) => {
            if (dryRun || type === 'quiet') return;
            pipGenerationStopped = false;
            syncPipViewCharacter();
            updatePipView({ status: 'generating', text: '' });

            if (!isIOSLiveActivityEnabled()) {
                resetIOSLiveActivityState();
            } else {
                iosGenerationStopped = false;
                iosReceivedReplyInTurn = false;
                iosGenerationCharacterName = resolveCurrentCharacterName();
                iosGenerationText = '';
                iosGenerationStatus = 'generating';
                if (iosGenerationStartedAt <= 0) {
                    iosGenerationStartedAt = now();
                }
                pushIOSGenerationStatusNow(buildIOSStatusPayload('generating'));
            }
            syncPipReopenBanner();
        });
        eventSource.on(event_types.STREAM_TOKEN_RECEIVED, (text) => {
            if (!pipGenerationStopped) {
                updatePipView({ status: 'generating', text: String(text || '') });
            }
            if (!isIOSLiveActivityEnabled()) {
                resetIOSLiveActivityState();
                return;
            }
            if (iosGenerationStopped) return;
            iosGenerationStatus = 'generating';
            if (iosGenerationStartedAt <= 0) {
                iosGenerationStartedAt = now();
            }
            iosGenerationText = String(text || '');
            syncIOSGenerationStatus();
        });
        eventSource.on(event_types.MESSAGE_RECEIVED, (messageId) => {
            const message = getChat()[messageId];
            if (!message || message.is_user) return;
            if (!pipGenerationStopped) {
                updatePipView({ name: message.name || getName2() || '', status: 'done', text: String(message.mes || '') });
                syncPipReopenBanner();
            }
            if (iosGenerationStopped) return;
            if (!isIOSLiveActivityEnabled()) {
                resetIOSLiveActivityState();
                return;
            }
            iosReceivedReplyInTurn = true;
            const characterName = message.name || resolveCurrentCharacterName();
            iosGenerationCharacterName = characterName;
            iosGenerationText = String(message.mes || '');
            iosGenerationStatus = 'done';
            pushIOSGenerationStatusNow(buildIOSStatusPayload('done', iosGenerationText, characterName));
            iosGenerationStartedAt = 0;
        });
        eventSource.on(event_types.IMPERSONATE_READY, (text) => {
            pipGenerationStopped = false;
            updatePipView({ status: 'done', text: String(text || '') });

            if (!isIOSLiveActivityEnabled()) {
                resetIOSLiveActivityState();
            } else {
                iosGenerationStopped = false;
                iosReceivedReplyInTurn = true;
                const characterName = resolveCurrentCharacterName();
                iosGenerationCharacterName = characterName;
                iosGenerationText = String(text || '');
                iosGenerationStatus = 'done';
                pushIOSGenerationStatusNow(buildIOSStatusPayload('done', iosGenerationText, characterName));
                iosGenerationStartedAt = 0;
            }
            syncPipReopenBanner();
        });
        eventSource.on(event_types.GENERATION_STOPPED, () => {
            pipGenerationStopped = true;
            updatePipView({ status: 'stopped' });

            iosGenerationStopped = true;
            if (!isIOSLiveActivityEnabled()) {
                resetIOSLiveActivityState();
            } else {
                iosGenerationStatus = 'stopped';
                pushIOSGenerationStatusNow(buildIOSStatusPayload('stopped'));
                iosGenerationStartedAt = 0;
            }
            syncPipReopenBanner();
        });
    }

    function syncMobileKeepAliveUi() {
        const $ = getJQuery();
        const doc = getDocument();
        const power_user = getPowerUser();
        if (!isMobile() && !hasNativeKeepAliveBridge()) {
            $('#luker_mobile_keep_alive').closest('label.checkbox_label').hide();
            return;
        }

        if (!initialized) {
            initKeepAlive();
            setPipPrimingEnabled(!!power_user.luker_mobile_keep_alive_web_pip_enabled);
            subscribeActivityGuard(onActivityGuardChanged);
            doc?.addEventListener?.('click', reopenPipOnGenerationTap, true);
            doc?.addEventListener?.('keydown', reopenPipOnGenerationKey, true);
            doc?.addEventListener?.('visibilitychange', () => {
                if (doc.visibilityState === 'visible') syncPipReopenBanner();
            });
            initPipViewFeed();
            onKeepAliveStateChanged(() => {
                const active = getActiveKeepAliveMode();
                const platform = getKeepAlivePlatform();
                if (platform === 'android') {
                    power_user.luker_mobile_keep_alive_android_enabled = active === 'android';
                    saveSettingsDebounced();
                    syncAndroidGenerationKeepAlive();
                }
                syncMobileKeepAliveCheckbox();
                syncPipReopenBanner();
            });
            initialized = true;
        }

        const supported = isKeepAliveSupported();
        const $row = $('#luker_mobile_keep_alive').closest('label.checkbox_label');
        $row.toggle(supported);
        syncMobileKeepAliveCheckbox();
        syncPipReopenBanner();
        if (!isIOSLiveActivityEnabled()) {
            resetIOSLiveActivityState({ emitIdleIfActive: true });
        }

        if (!supported) return;

        const platform = getKeepAlivePlatform();
        if (
            platform === 'android'
            && power_user.luker_mobile_keep_alive_android_enabled
            && getActiveKeepAliveMode() !== 'android'
        ) {
            setKeepAliveMode('android')
                .then(() => {
                    syncMobileKeepAliveCheckbox();
                    syncAndroidGenerationKeepAlive();
                })
                .catch((error) => {
                    console.warn('[Luker] Failed to restore Android background keep-alive', error);
                });
        } else {
            syncAndroidGenerationKeepAlive();
        }
    }

    return {
        scopedKeepAliveShouldHold,
        scopedKeepAliveActivationSync,
        syncAndroidGenerationKeepAlive,
        cancelScopedKeepAliveDeactivateTimer,
        syncPipReopenBanner,
        syncMobileKeepAliveUi,
    };
}

/**
 * Selects a random character (optionally filtered by tag) through selectCharacterById
 * so chat-switch confirmation guards are respected before active markers update.
 */
export async function selectRandomCharacter({
    tagName,
    characters,
    tagMap,
    findTagIdByName,
    selectCharacterById,
    setActiveCharacter,
    setActiveGroup,
    onEmpty = () => globalThis.toastr?.error('No characters found'),
    random = Math.random,
}) {
    function getRandomCharacterId() {
        if (!tagName) {
            if (!characters.length) {
                return undefined;
            }
            return Math.floor(random() * characters.length).toString();
        }

        const tagId = findTagIdByName(tagName);
        const taggedCharacters = Object.entries(tagMap)
            .filter(x => x[1].includes(tagId))
            .map(x => x[0])
            .filter(x => characters.find(y => y.avatar === x));
        const randomCharacter = taggedCharacters[Math.floor(random() * taggedCharacters.length)];
        const randomIndex = characters.findIndex(x => x.avatar === randomCharacter);
        if (randomIndex === -1) {
            return undefined;
        }
        return randomIndex.toString();
    }

    const characterId = getRandomCharacterId();
    if (!characterId || characters[characterId] === undefined) {
        onEmpty();
        return;
    }
    if (!await selectCharacterById(characterId)) {
        return '';
    }
    setActiveCharacter(characters[characterId]?.avatar);
    setActiveGroup(null);
    return characters[characterId]?.name;
}
