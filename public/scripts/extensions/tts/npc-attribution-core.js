// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure, DOM-free core for TTS NPC dialogue attribution.
 *
 * Parses each message's quoted dialogue lines into speaker-attributed
 * segments via a single forced tool-call LLM round-trip, caches the result
 * in the floor-state store keyed by message id, and keeps the provider
 * voiceMap topped up with discovered NPC names.
 */

import { getStringHash } from '../../lib/string-hash.js';
import { BUILTIN_PRESET_IDS } from '../../lib/builtin-presets.js';
import {
    renderConnectionProfileOptions as renderSharedConnectionProfileOptions,
    renderPluginOpenAIPresetOptions,
} from '../../lens-shared/preset-selectors.js';
import {
    executeToolTurn,
    normalizeToolCallRetryMax,
    requestToolTurn,
} from '../../lib/iter-tool-calling.js';
import { extractQuoteSegments } from './quote-segments.js';
import {
    ATTRIBUTION_SYSTEM_PROMPT,
    ATTRIBUTION_TOOL_NAME,
    ATTRIBUTION_TOOL_PARAMETERS,
    DEFAULT_VOICE_MARKER,
    DISABLED_VOICE_MARKER,
} from './defaults.js';

const MODULE_NAME = 'tts-npc-attribution';
const STATE_NAMESPACE = 'tts';

export function alignAttribution(toolSegments, quoteWindow) {
    const tools = Array.isArray(toolSegments) ? toolSegments : [];
    const consumed = new Set();
    let cursor = 0;
    return (Array.isArray(quoteWindow) ? quoteWindow : []).map((quote) => {
        let speaker = null;
        let hit = -1;
        for (let i = cursor; i < tools.length; i++) {
            if (consumed.has(i)) continue;
            const quoteText = String(tools[i]?.quote_text ?? '');
            if (quoteText.length > 0 && quoteText === quote.content) {
                hit = i;
                break;
            }
        }
        if (hit === -1) {
            for (let i = 0; i < tools.length; i++) {
                if (consumed.has(i)) continue;
                const quoteText = String(tools[i]?.quote_text ?? '');
                if (quoteText.length > 0 && quoteText === quote.content) {
                    hit = i;
                    break;
                }
            }
        }
        if (hit === -1) {
            for (let i = cursor; i < tools.length; i++) {
                if (consumed.has(i)) continue;
                const quoteText = String(tools[i]?.quote_text ?? '');
                if (quoteText.length > 0 && (quoteText.includes(quote.content) || quote.content.includes(quoteText))) {
                    hit = i;
                    break;
                }
            }
        }
        if (hit === -1) {
            for (let i = 0; i < Math.min(cursor, tools.length); i++) {
                if (consumed.has(i)) continue;
                const quoteText = String(tools[i]?.quote_text ?? '');
                if (quoteText.length > 0 && (quoteText.includes(quote.content) || quote.content.includes(quoteText))) {
                    hit = i;
                    break;
                }
            }
        }
        if (hit !== -1) {
            consumed.add(hit);
            if (hit >= cursor) cursor = hit + 1;
            speaker = tools[hit]?.speaker ?? null;
        }
        return { qIndex: quote.qIndex, speaker: typeof speaker === 'string' && speaker.length > 0 ? speaker : null };
    });
}

export function readAttributionFor(context, attributionMap, messageId) {
    const entry = attributionMap?.[String(messageId)];
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.segments)) {
        return null;
    }
    const message = Array.isArray(context?.chat) ? context.chat[messageId] : null;
    if (!message || typeof message.mes !== 'string') {
        return null;
    }
    if (getStringHash(message.mes) !== entry.mesHash) {
        return null;
    }
    return entry;
}

/**
 * Creates the TTS NPC attribution service with explicit host dependencies so
 * callers and tests need zero module-level mocking.
 *
 * @param {{
 *   getExtensionSettings: () => { tts: Record<string, any> },
 *   saveSettingsDebounced: () => void,
 *   initVoiceMap: () => Promise<void>,
 *   translate?: (text: string) => string,
 *   getConnectionProfiles?: () => Array<object>,
 * }} deps
 */
export function createNpcAttributionCore({
    getExtensionSettings,
    saveSettingsDebounced,
    initVoiceMap,
    translate = (s) => String(s ?? ''),
    getConnectionProfiles = () => [],
}) {
    const floorStateByFactory = new WeakMap();
    const inFlightParses = new Map();
    const warnedMessages = new Set();

    const getTtsSettings = () => getExtensionSettings().tts;

    function buildRoster(context, attributionMap) {
        const names = [];
        if (context) {
            names.push(String(context.name1 ?? ''));
            if (context.groupId === null) {
                names.push(String(context.name2 ?? ''));
            } else {
                const group = context.groups?.find(group => context.groupId == group.id);
                for (const member of group?.members ?? []) {
                    const character = (context.characters ?? []).find(char => char.avatar == member);
                    if (character) {
                        names.push(character?.data?.name ?? character.name);
                    }
                }
            }
        }
        // Names already managed in the voice map (manually pre-configured NPCs
        // and speakers the attribution pass discovered before) are legitimate
        // speaker candidates — hand them to the model so it can attribute
        // known NPCs instead of inventing fresh spellings.
        const ttsSettings = getTtsSettings();
        const providerName = ttsSettings.currentProvider;
        const providerVoiceMap = ttsSettings?.[providerName]?.voiceMap;
        if (providerVoiceMap && typeof providerVoiceMap === 'object' && !Array.isArray(providerVoiceMap)) {
            for (const key of Object.keys(providerVoiceMap)) {
                const bareName = key.includes(' (') ? key.slice(0, key.lastIndexOf(' (')) : key;
                names.push(bareName);
            }
        }
        for (const entry of Object.values(attributionMap ?? {})) {
            for (const segment of entry?.segments ?? []) {
                if (typeof segment?.speaker === 'string' && segment.speaker.length > 0) {
                    names.push(segment.speaker);
                }
            }
        }
        return [...new Set(names.map(n => n.trim()).filter(n => n.length > 0 && n !== DEFAULT_VOICE_MARKER && n !== DISABLED_VOICE_MARKER))];
    }

    function buildUserPrompt(context, attributionMap, message) {
        const roster = buildRoster(context, attributionMap);
        const recent = [];
        for (let i = context.chat.length - 3; i < context.chat.length - 1; i++) {
            if (i >= 0 && context.chat[i] && typeof context.chat[i].mes === 'string') {
                recent.push(`${context.chat[i].name ?? 'Unknown'}: ${context.chat[i].mes}`);
            }
        }
        return [
            `Author: ${message.name ?? 'Unknown'}`,
            `Roster: ${roster.join(', ')}`,
            recent.length ? `Recent:\n${recent.join('\n---\n')}` : 'Recent: (none)',
            `Message:\n${message.mes}`,
        ].join('\n\n');
    }

    async function getFloorStateInstance(context) {
        const factory = context?.createFloorState;
        if (typeof factory !== 'function') {
            throw new Error('[tts] createFloorState API is unavailable in extension context.');
        }
        let promise = floorStateByFactory.get(factory);
        if (!promise) {
            promise = Promise.resolve(factory.call(context, { namespace: STATE_NAMESPACE }))
                .catch((err) => {
                    if (floorStateByFactory.get(factory) === promise) {
                        floorStateByFactory.delete(factory);
                    }
                    throw err;
                });
            floorStateByFactory.set(factory, promise);
        }
        return promise;
    }

    async function loadAttributionMap(context) {
        try {
            const fs = await getFloorStateInstance(context);
            const readyResult = await fs.ready();
            if (readyResult && readyResult.ok === false) {
                console.warn(`[${MODULE_NAME}] floor-state ready failed (${readyResult.reason}): ${readyResult.hint}`);
                return {};
            }
            const getResult = await fs.get();
            if (!getResult.ok) {
                console.warn(`[${MODULE_NAME}] floor-state get failed (${getResult.reason}): ${getResult.hint}`);
                return {};
            }
            const data = getResult.state;
            return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
        } catch (error) {
            console.warn(`[${MODULE_NAME}] floor-state unavailable, degrading to no cache`, error);
            return {};
        }
    }

    async function commitAttribution(context, messageId, mesHash, segments) {
        const message = Array.isArray(context?.chat) ? context.chat[messageId] : null;
        if (!message) {
            return { ok: false, reason: 'message_missing' };
        }
        const swipeIdRaw = message.swipe_id;
        const swipeId = Number.isInteger(swipeIdRaw) && swipeIdRaw >= 0 ? swipeIdRaw : 0;
        const fs = await getFloorStateInstance(context);
        return fs.patch(
            [{ op: 'add', path: `/${messageId}`, value: { mesHash, segments } }],
            { floor: messageId, swipeId },
        );
    }

    async function ensureNpcVoiceMapEntries(providerName, names) {
        const ttsSettings = getTtsSettings();
        const providerSettings = ttsSettings?.[providerName];
        if (!providerSettings || typeof providerName !== 'string' || providerName.length === 0) {
            return [];
        }
        if (!providerSettings.voiceMap || typeof providerSettings.voiceMap !== 'object') {
            providerSettings.voiceMap = {};
        }
        const multiVoice = ttsSettings.multi_voice_enabled === true;
        const added = [];
        for (const rawName of Array.isArray(names) ? names : []) {
            const name = String(rawName ?? '').trim();
            if (!name || name === DEFAULT_VOICE_MARKER || name === DISABLED_VOICE_MARKER) continue;
            const keys = multiVoice ? [name, `${name} ("Quotes")`, `${name} (*Text inside asterisks*)`, `${name} (Other text)`] : [name];
            let fresh = false;
            for (const key of keys) {
                if (!(key in providerSettings.voiceMap)) {
                    providerSettings.voiceMap[key] = DEFAULT_VOICE_MARKER;
                    fresh = true;
                }
            }
            if (fresh) {
                added.push(name);
            }
        }
        if (added.length > 0) {
            saveSettingsDebounced();
            await initVoiceMap().catch((error) => {
                console.warn(`[${MODULE_NAME}] voiceMap panel refresh failed`, error);
            });
        }
        return added;
    }

    function resolveTtsTaskAi(context, ownConnection = '', ownPreset = '') {
        const conn = String(ownConnection || '').trim();
        const pre = String(ownPreset || '').trim();
        const resolved = context.resolveTaskAi({
            role: 'auxiliary',
            ownConnection: conn,
            ownPreset: pre,
        });
        return {
            apiPresetName: String(resolved?.apiPresetName || '').trim(),
            llmPresetName: String(resolved?.llmPresetName ?? '').trim(),
        };
    }

    async function parseAndCacheAttribution(context, messageId, { force = false } = {}) {
        const settings = getTtsSettings();
        if (!settings.npcAttributionEnabled) return null;
        const message = Array.isArray(context?.chat) ? context.chat[messageId] : null;
        if (!message || typeof message.mes !== 'string') return null;

        const quoteWindow = extractQuoteSegments(message.mes);
        if (quoteWindow.length === 0) return null;

        const attributionMap = await loadAttributionMap(context);
        const cached = readAttributionFor(context, attributionMap, messageId);
        if (cached && !force) {
            return { segments: cached.segments, addedVoices: [] };
        }
        const existing = inFlightParses.get(messageId);
        if (existing) {
            return await existing;
        }
        const runParse = (async () => {
            try {
                const mesHash = getStringHash(message.mes);
                const taskMessages = [
                    { role: 'system', content: ATTRIBUTION_SYSTEM_PROMPT },
                    { role: 'user', content: buildUserPrompt(context, attributionMap, message) },
                ];
                const attributionTools = [{
                    type: 'function',
                    function: {
                        name: ATTRIBUTION_TOOL_NAME,
                        description: 'Report the speaker for each quoted line of dialogue in the message.',
                        parameters: ATTRIBUTION_TOOL_PARAMETERS,
                    },
                }];
                const { apiPresetName, llmPresetName } = resolveTtsTaskAi(
                    context,
                    settings.npcAttributionApiPresetName,
                    settings.npcAttributionPresetName,
                );
                const maxRetries = normalizeToolCallRetryMax(settings.npcAttributionRetryMax, 0);
                const activeMessages = [...taskMessages];
                const usedToolCallIds = new Set();
                const emptyMsg = `Model response did not contain a '${ATTRIBUTION_TOOL_NAME}' tool call.`;
                let args = null;
                for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
                    let turn;
                    try {
                        turn = await requestToolTurn(context, {
                            toolCallRetryMax: settings.npcAttributionRetryMax,
                            rpmLimit: 0,
                        }, {
                            taskMessages: activeMessages,
                            apiPresetName,
                            llmPresetName,
                            tools: attributionTools,
                            toolChoice: { type: 'function', function: { name: ATTRIBUTION_TOOL_NAME } },
                            requiredFunctionName: ATTRIBUTION_TOOL_NAME,
                            retriesOverride: 0,
                            reservedToolCallIds: usedToolCallIds,
                            logLabel: `${MODULE_NAME}:${ATTRIBUTION_TOOL_NAME}`,
                        });
                    } catch (err) {
                        const nonRetryable = err?.name === 'AbortError'
                            || err?.code === 'aborted'
                            || err?.nonRetryable === true
                            || err?.code === 'capability_conflict'
                            || err?.cause?.nonRetryable === true
                            || err?.cause?.code === 'capability_conflict';
                        if (nonRetryable || attempt >= maxRetries) {
                            throw err;
                        }
                        continue;
                    }
                    const calls = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
                    if (calls.length === 0) {
                        if (attempt >= maxRetries) {
                            throw new Error(emptyMsg);
                        }
                        continue;
                    }
                    const { assistantMessage, toolMessages, outcomes } = await executeToolTurn(turn, {
                        tools: attributionTools,
                        allowedNames: [ATTRIBUTION_TOOL_NAME],
                        execute: (call) => {
                            if (call.name === ATTRIBUTION_TOOL_NAME && args === null) {
                                args = call.args;
                            }
                            return { ok: true };
                        },
                    });
                    if (args !== null) {
                        break;
                    }
                    if (attempt >= maxRetries) {
                        throw new Error(outcomes.find(o => !o.ok)?.error || emptyMsg);
                    }
                    for (const outcome of outcomes) {
                        if (outcome.id) usedToolCallIds.add(outcome.id);
                    }
                    activeMessages.push(assistantMessage, ...toolMessages);
                }
                if (args === null) {
                    throw new Error(emptyMsg);
                }
                const segments = alignAttribution(Array.isArray(args?.segments) ? args.segments : [], quoteWindow);
                const commit = await commitAttribution(context, messageId, mesHash, segments);
                if (commit && commit.ok === false && !warnedMessages.has(messageId)) {
                    warnedMessages.add(messageId);
                    console.warn(`[${MODULE_NAME}] floor-state commit rejected for message ${messageId} (${commit.reason}): ${commit.hint}`);
                }
                const providerName = getTtsSettings().currentProvider;
                const addedVoices = await ensureNpcVoiceMapEntries(
                    providerName,
                    segments.map(s => s.speaker).filter(s => typeof s === 'string' && s.length > 0),
                );
                return { segments, addedVoices };
            } catch (error) {
                if (!warnedMessages.has(messageId)) {
                    warnedMessages.add(messageId);
                    console.warn(`[${MODULE_NAME}] parse failed for message ${messageId}`, error);
                }
                throw error;
            } finally {
                inFlightParses.delete(messageId);
            }
        })();
        inFlightParses.set(messageId, runParse);
        return await runParse;
    }

    async function ensureAttributionForPlayback(context, messageId) {
        const settings = getTtsSettings();
        if (!settings?.npcAttributionEnabled || !Number.isInteger(messageId)) return null;
        const inFlight = inFlightParses.get(messageId);
        if (inFlight) {
            return await inFlight;
        }
        const attributionMap = await loadAttributionMap(context);
        const cached = readAttributionFor(context, attributionMap, messageId);
        if (cached) {
            return { segments: cached.segments, addedVoices: [] };
        }
        return await parseAndCacheAttribution(context, messageId);
    }

    function getTtsPresetOptions(context, selectedName = '') {
        return renderPluginOpenAIPresetOptions(context, selectedName, {
            mode: 'root',
            defaultBuiltin: BUILTIN_PRESET_IDS.pluginOnly,
            missingLabel: translate('(missing)'),
            translate,
        });
    }

    function getTtsConnectionOptions(selectedName = '') {
        return renderSharedConnectionProfileOptions(getConnectionProfiles(), selectedName, {
            emptyLabel: translate('Follow Background Helper API'),
            missingLabel: translate('(missing)'),
        });
    }

    function markWarnedMessage(messageId) {
        if (warnedMessages.has(messageId)) return false;
        warnedMessages.add(messageId);
        return true;
    }

    return {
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
        markWarnedMessage,
    };
}
