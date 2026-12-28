/**
 * TTS NPC dialogue attribution host binding and inline DOM controls.
 *
 * Delegates all parsing, floor-state caching, voice-map top-up, and selector
 * rendering to `npc-attribution-core.js` while wiring SillyTavern globals and
 * inline `<q>` play-button DOM handlers here.
 */

import { extension_settings, getContext } from '../../extensions.js';
import { saveSettingsDebounced } from '../../../script.js';
import { translate } from '../../i18n.js';
import { getChatCompletionConnectionProfiles } from '../connection-manager/profile-resolver.js';
import { extractQuoteSegments } from './quote-segments.js';
import { enqueueSegmentPlayback, initVoiceMap } from './index.js';
import { ATTRIBUTION_TOOL_PARAMETERS } from './defaults.js';
import { createNpcAttributionCore } from './npc-attribution-core.js';

export { ATTRIBUTION_TOOL_PARAMETERS };

const core = createNpcAttributionCore({
    getExtensionSettings: () => extension_settings,
    saveSettingsDebounced,
    initVoiceMap,
    translate,
    getConnectionProfiles: getChatCompletionConnectionProfiles,
});

export const {
    getFloorStateInstance,
    loadAttributionMap,
    readAttributionFor,
    commitAttribution,
    alignAttribution,
    buildRoster,
    ensureNpcVoiceMapEntries,
    parseAndCacheAttribution,
    ensureAttributionForPlayback,
    getTtsPresetOptions,
    getTtsConnectionOptions,
} = core;

/**
 * Decorate every <q> in the message body with a small play button.
 * Idempotent — messages already decorated are left as-is.
 * @param {number} messageId chat array index
 */
export function decorateMessageWithPlayButtons(messageId) {
    const context = getContext();
    const message = Array.isArray(context?.chat) ? context.chat[messageId] : null;
    if (!message || typeof message.mes !== 'string') return;
    const mesBlock = document.querySelector(`.mes[mesid="${messageId}"] .mes_text`);
    if (!mesBlock) return;
    const quoteNodes = mesBlock.querySelectorAll('q');
    if (quoteNodes.length === 0) return;
    const alreadyDecorated = mesBlock.querySelector('q .tts_q_play');
    if (alreadyDecorated) return;
    // Align DOM <q> nodes with the raw-text quote window by content, not
    // ordinal: messageFormatting masks quotes inside <...> tag attributes
    // (e.g. <font color="red">) before the <q> pass, so raw ordinal counts
    // can exceed the DOM count and shift every index after the gap. A
    // forward-only cursor keeps each button's data-qindex pointing at the
    // same window entry the click handler will re-extract from raw mes.
    const quoteWindow = extractQuoteSegments(message.mes);
    let cursor = 0;
    quoteNodes.forEach((quoteNode) => {
        const text = quoteNode.textContent;
        let matchedIndex = -1;
        for (let i = cursor; i < quoteWindow.length; i++) {
            if (quoteWindow[i].full === text) {
                matchedIndex = quoteWindow[i].qIndex;
                cursor = i + 1;
                break;
            }
        }
        if (matchedIndex === -1) return;
        const playButton = document.createElement('span');
        playButton.className = 'tts_q_play fa-solid fa-volume-high';
        playButton.dataset.qindex = String(matchedIndex);
        playButton.setAttribute('data-i18n', '[title]Play this line');
        playButton.setAttribute('title', translate('Play this line'));
        playButton.addEventListener('click', onInlinePlayButtonClick);
        quoteNode.appendChild(playButton);
    });
}

async function onInlinePlayButtonClick(event) {
    event.preventDefault();
    event.stopPropagation();
    const button = event.currentTarget;
    const mesBlock = button.closest('.mes');
    const messageId = Number(mesBlock?.getAttribute('mesid'));
    const qIndex = Number(button.dataset.qindex);
    const context = getContext();
    const message = Array.isArray(context?.chat) ? context.chat[messageId] : null;
    if (!message || !Number.isInteger(messageId) || !Number.isInteger(qIndex)) return;

    const quoteWindow = extractQuoteSegments(message.mes);
    const segment = quoteWindow.find(s => s.qIndex === qIndex);
    if (!segment) return;

    let speaker = null;
    if (extension_settings.tts.npcAttributionEnabled && extension_settings.tts.enabled) {
        const attributionMap = await loadAttributionMap(context);
        const entry = readAttributionFor(context, attributionMap, messageId);
        let matched = entry?.segments?.find(s => s.qIndex === qIndex)?.speaker;
        if (typeof matched === 'string' && matched.length > 0) {
            speaker = matched;
        } else if (entry === null) {
            // No valid cache for this message yet — wait for the lazy parse,
            // then retry the lookup once.
            const icon = button.className;
            button.className = 'tts_q_play fa-solid fa-spinner fa-spin';
            try {
                const parsed = await parseAndCacheAttribution(context, messageId);
                if (parsed) {
                    matched = parsed.segments.find(s => s.qIndex === qIndex)?.speaker;
                    if (typeof matched === 'string' && matched.length > 0) {
                        speaker = matched;
                    }
                }
            } catch (error) {
                if (core.markWarnedMessage(messageId)) {
                    console.warn(`[tts] NPC attribution parse failed for message ${messageId}`, error);
                }
            } finally {
                button.className = icon;
            }
        }
    }

    enqueueSegmentPlayback(speaker ?? message.name, segment.content, message, messageId);
}
