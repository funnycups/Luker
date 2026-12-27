import { cancelTtsPlay, eventSource, event_types, getCurrentChatId, isStreamingEnabled, name2, saveSettingsDebounced, substituteParams } from '../../../script.js';
import { ModuleWorkerWrapper, extension_settings, getContext } from '../../extensions.js';
import { delay, escapeRegex, getBase64Async, getStringHash, onlyUnique, regexFromString } from '../../utils.js';
import { accountStorage } from '../../util/AccountStorage.js';
import { power_user } from '../../power-user.js';
import { SlashCommandParser } from '../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../slash-commands/SlashCommandArgument.js';
import { SlashCommandEnumValue, enumTypes } from '../../slash-commands/SlashCommandEnumValue.js';
import { enumIcons } from '../../slash-commands/SlashCommandCommonEnumsProvider.js';
import { POPUP_TYPE, Popup, callGenericPopup } from '../../popup.js';
import { applyLocale, t, translate } from '/scripts/i18n.js';
import { loadAttributionMap, readAttributionFor, parseAndCacheAttribution, ensureAttributionForPlayback, decorateMessageWithPlayButtons, ensureNpcVoiceMapEntries } from './npc-attribution.js';
import { extractQuoteSegments, attachQuoteIndices } from './quote-segments.js';
import {
    DEFAULT_VOICE_MARKER,
    DISABLED_VOICE_MARKER,
    SYSTEM_VOICE_ALIASES,
    defaultSettings,
} from './defaults.js';
import { createTtsSettingsUi } from './settings-ui.js';
import { createTtsProviderRegistry } from './provider-registry.js';
import { subscribeBindingLifecycle, syncNamedBinding } from '../../lib/binding-lifecycle.js';

const UPDATE_INTERVAL = 1000;
const wrapper = new ModuleWorkerWrapper(moduleWorker);

let voiceMapEntries = [];
let voiceMap = {}; // {charName:voiceid, charName2:voiceid2}
let lastChatId = null;
let lastMessage = null;
let lastMessageHash = null;
let periodicMessageGenerationTimer = null;
let lastPositionOfParagraphEnd = -1;
let currentInitVoiceMapPromise = null;

export function isSystemVoiceAlias(name) {
    return SYSTEM_VOICE_ALIASES.has(name);
}

export function getPreviewString(lang) {
    const previewStrings = {
        'en-US': 'The quick brown fox jumps over the lazy dog',
        'en-GB': 'Sphinx of black quartz, judge my vow',
        'fr-FR': 'Portez ce vieux whisky au juge blond qui fume',
        'de-DE': 'Victor jagt zwölf Boxkämpfer quer über den großen Sylter Deich',
        'it-IT': 'Pranzo d\'acqua fa volti sghembi',
        'es-ES': 'Quiere la boca exhausta vid, kiwi, piña y fugaz jamón',
        'es-MX': 'Fabio me exige, sin tapujos, que añada cerveza al whisky',
        'ru-RU': 'В чащах юга жил бы цитрус? Да, но фальшивый экземпляр!',
        'pt-BR': 'Vejo xá gritando que fez show sem playback.',
        'pt-PR': 'Todo pajé vulgar faz boquinha sexy com kiwi.',
        'uk-UA': 'Фабрикуймо гідність, лящім їжею, ґав хапаймо, з\'єднавці чаш!',
        'pl-PL': 'Pchnąć w tę łódź jeża lub ośm skrzyń fig',
        'cs-CZ': 'Příliš žluťoučký kůň úpěl ďábelské ódy',
        'sk-SK': 'Vyhŕňme si rukávy a vyprážajme čínske ryžové cestoviny',
        'hu-HU': 'Árvíztűrő tükörfúrógép',
        'tr-TR': 'Pijamalı hasta yağız şoföre çabucak güvendi',
        'nl-NL': 'De waard heeft een kalfje en een pinkje opgegeten',
        'sv-SE': 'Yxskaftbud, ge vårbygd, zinkqvarn',
        'da-DK': 'Quizdeltagerne spiste jordbær med fløde, mens cirkusklovnen Walther spillede på xylofon',
        'ja-JP': 'いろはにほへと　ちりぬるを　わかよたれそ　つねならむ　うゐのおくやま　けふこえて　あさきゆめみし　ゑひもせす',
        'ko-KR': '가나다라마바사아자차카타파하',
        'zh-CN': '我能吞下玻璃而不伤身体',
        'ro-RO': 'Muzicologă în bej vând whisky și tequila, preț fix',
        'bg-BG': 'Щъркелите се разпръснаха по цялото небе',
        'el-GR': 'Ταχίστη αλώπηξ βαφής ψημένη γη, δρασκελίζει υπέρ νωθρού κυνός',
        'fi-FI': 'Voi veljet, miksi juuri teille myin nämä vehkeet?',
        'he-IL': 'הקצינים צעקו: "כל הכבוד לצבא הצבאות!"',
        'id-ID': 'Jangkrik itu memang enak, apalagi kalau digoreng',
        'ms-MY': 'Muzik penyanyi wanita itu menggambarkan kehidupan yang penuh dengan duka nestapa',
        'th-TH': 'เป็นไงบ้างครับ ผมชอบกินข้าวผัดกระเพราหมูกรอบ',
        'vi-VN': 'Cô bé quàng khăn đỏ đang ngồi trên bãi cỏ xanh',
        'ar-SA': 'أَبْجَدِيَّة عَرَبِيَّة',
        'hi-IN': 'श्वेता ने श्वेता के श्वेते हाथों में श्वेता का श्वेता चावल पकड़ा',
    };
    const fallbackPreview = 'Neque porro quisquam est qui dolorem ipsum quia dolor sit amet';

    return previewStrings[lang] ?? fallbackPreview;
}

/**
 * Registers a TTS provider.
 * @param {string} name Name of the TTS provider to register.
 * @param {function} provider Provider class.
 */
export function registerTtsProvider(name, provider) {
    providerRegistry.register(name, provider);
    console.info(`Registered TTS provider: ${name}`);
    settingsUi?.refresh();

    // Load if it was previously selected
    if (extension_settings.tts.currentProvider === name) {
        void loadTtsProvider(name).catch((error) => {
            console.error(`[tts] Failed to load registered TTS provider "${name}":`, error);
        });
    }
}

/**
 * Removes a TTS provider that was added with registerTtsProvider, e.g. when its extension is disabled.
 * @param {string} name Name of the TTS provider to remove.
 */
export function unregisterTtsProvider(name) {
    if (!providerRegistry.unregister(name)) {
        return;
    }
    settingsUi?.refresh();
    console.info(`Unregistered TTS provider: ${name}`);

    // Stop using the provider, but keep it selected in the settings: it is loaded again if it comes back.
    if (ttsProviderName === name || loadingProviderName === name) {
        providerLoadSeq += 1;
        if (typeof ttsProvider?.dispose === 'function') {
            ttsProvider.dispose();
        }
        showProviderUnavailable(name);
    }
}

/**
 * Leaves the TTS extension without an active provider and says so in the status line.
 * @param {string} name Name of the provider that is not available
 */
function showProviderUnavailable(name) {
    ttsProvider = undefined;
    ttsProviderName = undefined;
    $('#tts_provider_settings').html('');
    setTtsStatus(t`TTS provider "${name}" is not available. It is added by an extension that is not loaded.`, false);
}

const BUILTIN_TTS_PROVIDER_LOADERS = {
    AllTalk: () => import('./alltalk.js').then(m => m.AllTalkTtsProvider),
    Azure: () => import('./azure.js').then(m => m.AzureTtsProvider),
    Chatterbox: () => import('./chatterbox.js').then(m => m.ChatterboxTtsProvider),
    Chutes: () => import('./chutes.js').then(m => m.ChutesTtsProvider),
    'CosyVoice (Unofficial)': () => import('./cosyvoice.js').then(m => m.CosyVoiceProvider),
    Edge: () => import('./edge.js').then(m => m.EdgeTtsProvider),
    ElevenLabs: () => import('./elevenlabs.js').then(m => m.ElevenLabsTtsProvider),
    'Electron Hub': () => import('./electronhub.js').then(m => m.ElectronHubTtsProvider),
    'Fish Audio': () => import('./fish-audio.js').then(m => m.FishAudioTtsProvider),
    'Google Translate': () => import('./google-translate.js').then(m => m.GoogleTranslateTtsProvider),
    'Google Gemini TTS': () => import('./google-native.js').then(m => m.GoogleNativeTtsProvider),
    GSVI: () => import('./gsvi.js').then(m => m.GSVITtsProvider),
    'GPT-SoVITS-Adapter': () => import('./gpt-sovits-adapter.js').then(m => m.GptSoVITSAdapterProvider),
    'GPT-SoVITS-V2 (Unofficial)': () => import('./gpt-sovits-v2.js').then(m => m.GptSovitsV2Provider),
    Kokoro: () => import('./kokoro.js').then(m => m.KokoroTtsProvider),
    MiniMax: () => import('./minimax.js').then(m => m.MiniMaxTtsProvider),
    Novel: () => import('./novel.js').then(m => m.NovelTtsProvider),
    OpenAI: () => import('./openai.js').then(m => m.OpenAITtsProvider),
    'OpenAI Compatible': () => import('./openai-compatible.js').then(m => m.OpenAICompatibleTtsProvider),
    Pollinations: () => import('./pollinations.js').then(m => m.PollinationsTtsProvider),
    SBVits2: () => import('./sbvits2.js').then(m => m.SBVits2TtsProvider),
    Silero: () => import('./silerotts.js').then(m => m.SileroTtsProvider),
    SpeechT5: () => import('./speecht5.js').then(m => m.SpeechT5TtsProvider),
    System: () => import('./system.js').then(m => m.SystemTtsProvider),
    'TTS WebUI': () => import('./tts-webui.js').then(m => m.TtsWebuiProvider),
    VITS: () => import('./vits.js').then(m => m.VITSTtsProvider),
    VoxSherpa: () => import('./voxsherpa.js').then(m => m.VoxSherpaTtsProvider),
    XTTSv2: () => import('./xtts.js').then(m => m.XTTSTtsProvider),
    Volcengine: () => import('./volcengine.js').then(m => m.VolcengineTtsProvider),
};
const providerRegistry = createTtsProviderRegistry(BUILTIN_TTS_PROVIDER_LOADERS);
let ttsProvider;
let ttsProviderName;
let providerLoadSeq = 0;
let currentProviderLoadPromise = null;
let loadingProviderName = null;


async function onNarrateOneMessage() {
    audioElement.src = '/sounds/silence.mp3';
    const context = getContext();
    const id = $(this).closest('.mes').attr('mesid');
    const message = context.chat[id];

    if (!message) {
        return;
    }

    if (extension_settings.tts.enabled) {
        await ensureCurrentProviderLoaded();
    }

    resetTtsPlayback();
    processAndQueueTtsMessage(message, Number(id), { manual: true });
    moduleWorker();
    if (extension_settings.tts.npcAttributionEnabled && extension_settings.tts.enabled) {
        parseAndCacheAttribution(context, Number(id)).catch((error) => {
            console.warn(`[tts] NPC attribution lazy parse failed for message ${id}`, error);
        });
    }
}

async function onNarrateText(args, text) {
    if (!text) {
        return '';
    }

    if (!extension_settings.tts.enabled) {
        toastr.warning(translate('TTS is disabled. Please enable it in the extension settings.'));
        return '';
    }

    await ensureCurrentProviderLoaded();

    audioElement.src = '/sounds/silence.mp3';

    // To load all characters in the voice map, set unrestricted to true
    await initVoiceMap(true);

    const baseName = args?.voice || name2;
    const name = (isSystemVoiceAlias(baseName) ? DEFAULT_VOICE_MARKER : baseName) || DEFAULT_VOICE_MARKER;

    const voiceMapEntry = voiceMap[name] === DEFAULT_VOICE_MARKER
        ? voiceMap[DEFAULT_VOICE_MARKER]
        : voiceMap[name];

    if (voiceMapEntry === DISABLED_VOICE_MARKER) {
        toastr.info(`TTS voice for ${name} is disabled.`);
        await initVoiceMap(false);
        return;
    }

    if (!voiceMapEntry) {
        toastr.info(`Specified voice for ${name} was not found. Check the TTS extension settings.`);
        await initVoiceMap(false);
        return;
    }

    resetTtsPlayback();
    processAndQueueTtsMessage({ mes: text, name: name }, null, { manual: true });
    await moduleWorker();

    // Return back to the chat voices
    await initVoiceMap(false);
    return '';
}

async function moduleWorker() {
    if (!extension_settings.tts.enabled) {
        return;
    }

    processTtsQueue();
    processAudioJobQueue();
    updateUiAudioPlayState();
}

function resetTtsPlayback() {
    // Stop system TTS utterance
    cancelTtsPlay();

    // Clear currently processing jobs
    currentTtsJob = null;
    currentAudioJob = null;

    // Reset audio element
    audioElement.currentTime = 0;
    audioElement.src = '';

    // Clear any queue items
    ttsJobQueue.splice(0, ttsJobQueue.length);
    audioJobQueue.splice(0, audioJobQueue.length);

    // Set audio ready to process again
    audioQueueProcessorReady = true;
}

function isTtsProcessing() {
    let processing = false;

    // Check job queues
    if (ttsJobQueue.length > 0 || audioJobQueue.length > 0) {
        processing = true;
    }
    // Check current jobs
    if (currentTtsJob != null || currentAudioJob != null) {
        processing = true;
    }
    return processing;
}

/**
 * @typedef {ChatMessage & { id?: number, manual?: boolean, segmentText?: string, segmentType?: string }} TtsMessage
 */

/**
 * Clones a message, attaches the given message ID, then splits by paragraphs
 * (if enabled) and adds each part to the TTS job queue.
 * @param {ChatMessage} message - The message object to be processed.
 * @param {number|null} [messageId=null] - The chat message index to associate with TTS events.
 * @param {object} [options={}] - Additional options for processing.
 * @param {boolean} [options.manual=false] - Whether this TTS job was manually triggered (e.g., from the UI) rather than automatically from a new chat message.
 * @returns {void}
 */
function processAndQueueTtsMessage(message, messageId = null, { manual = false } = {}) {
    /** @type {TtsMessage} */
    const clone = structuredClone(message);
    clone.id = messageId ?? null;
    clone.manual = manual ?? false;
    clone.originalMes = clone.mes;

    if (!extension_settings.tts.narrate_by_paragraphs) {
        ttsJobQueue.push(clone);
        return;
    }

    const lines = clone.mes.split('\n');
    const fullQuoteWindow = extractQuoteSegments(clone.originalMes);
    let quoteOffset = 0;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (line.length === 0) {
            continue;
        }

        const lineQuoteCount = extractQuoteSegments(line).length;
        const lineQuotes = fullQuoteWindow.slice(quoteOffset, quoteOffset + lineQuoteCount);
        quoteOffset += lineQuoteCount;

        ttsJobQueue.push(
            Object.assign({}, clone, {
                mes: line,
                paragraphQuotes: lineQuotes,
            }),
        );
    }
}

function redactSensitiveFields(value) {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(redactSensitiveFields);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (/api[_-]?key|access[_-]?key|token|secret|password/i.test(k) && v) {
            out[k] = '[REDACTED]';
        } else {
            out[k] = redactSensitiveFields(v);
        }
    }
    return out;
}

function debugTtsPlayback() {
    console.log(JSON.stringify(
        {
            'ttsProviderName': ttsProviderName,
            'voiceMap': voiceMap,
            'audioPaused': audioPaused,
            'audioJobQueue': audioJobQueue,
            'currentAudioJob': currentAudioJob,
            'audioQueueProcessorReady': audioQueueProcessorReady,
            'ttsJobQueue': ttsJobQueue,
            'currentTtsJob': currentTtsJob,
            'ttsConfig': redactSensitiveFields(extension_settings.tts),
        },
    ));
}
globalThis.debugTtsPlayback = debugTtsPlayback;

//##################//
//   Audio Control  //
//##################//

let audioElement = new Audio();
audioElement.id = 'tts_audio';
audioElement.autoplay = true;
audioElement.addEventListener('ended', completeCurrentAudioJob);
audioElement.addEventListener('canplay', () => {
    if (!currentAudioJob) return;
    console.debug('Starting TTS playback');
    audioElement.playbackRate = extension_settings.tts.playback_rate;
    audioElement.play();
});

/**
 * @type AudioJob[] Audio job queue
 * @typedef {{audioBlob: Blob | string, char: string}} AudioJob Audio job object
 */
const audioJobQueue = [];
/**
 * @type AudioJob Current audio job
 */
let currentAudioJob;
let audioPaused = false;
let audioQueueProcessorReady = true;

/**
 * Play audio data from audio job object.
 * @param {AudioJob} audioJob Audio job object
 * @returns {Promise<void>} Promise that resolves when audio playback is started
 */
async function playAudioData(audioJob) {
    const { audioBlob, char } = audioJob;
    // Since current audio job can be cancelled, don't playback if it is null
    if (currentAudioJob == null) {
        console.log('Cancelled TTS playback because currentAudioJob was null');
        return;
    }
    let srcUrl;
    if (audioBlob instanceof Blob) {
        srcUrl = await getBase64Async(audioBlob);
        if (currentAudioJob !== audioJob) return;

        // VRM lip sync
        if (extension_settings.vrm?.enabled && typeof globalThis.vrmLipSync === 'function') {
            await globalThis.vrmLipSync(audioBlob, char);
            if (currentAudioJob !== audioJob) return;
        }
    } else if (typeof audioBlob === 'string') {
        srcUrl = audioBlob;
    } else {
        throw `TTS received invalid audio data type ${typeof audioBlob}`;
    }
    if (currentAudioJob !== audioJob) return;
    audioElement.src = srcUrl;
}

globalThis.tts_preview = function (id) {
    const audio = document.getElementById(id);

    if (audio instanceof HTMLAudioElement && !$(audio).data('disabled')) {
        audio.play();
    } else {
        void ensureCurrentProviderLoaded()
            .then((provider) => {
                if (!provider) {
                    throw new Error('No TTS provider is loaded.');
                }
                return provider.previewTtsVoice(id);
            })
            .catch(error => {
                toastr.error(error.toString(), 'TTS Preview Failed');
                console.error(error);
            });
    }
};

async function onTtsVoicesClick() {
    const container = document.createElement('div');

    try {
        const provider = await ensureCurrentProviderLoaded();
        if (!provider) {
            throw new Error('No TTS provider is loaded.');
        }
        const voiceIds = await provider.fetchTtsVoiceObjects();

        for (const voice of voiceIds) {
            const row = document.createElement('div');
            row.className = 'voice_preview';

            const langEl = document.createElement('span');
            langEl.className = 'voice_lang';
            langEl.textContent = String(voice.lang || '');

            const nameEl = document.createElement('b');
            nameEl.className = 'voice_name';
            nameEl.textContent = String(voice.name || '');

            const playIcon = document.createElement('i');
            playIcon.className = 'fa-solid fa-play';
            playIcon.addEventListener('click', () => globalThis.tts_preview(String(voice.voice_id || '')));

            row.append(langEl, nameEl, playIcon);
            container.appendChild(row);

            if (voice.preview_url) {
                const audio = document.createElement('audio');
                audio.id = String(voice.voice_id || '');
                audio.src = String(voice.preview_url);
                audio.dataset.disabled = String(voice.preview_url == false);
                container.appendChild(audio);
            }
        }
    } catch {
        container.textContent = 'Could not load voices list. Check your API key.';
    }

    callGenericPopup(container, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true });
}

function updateUiAudioPlayState() {
    if (extension_settings.tts.enabled == true) {
        $('#ttsExtensionMenuItem').show();
        let img;
        // Give user feedback that TTS is active by setting the stop icon if processing or playing
        if (!audioElement.paused || isTtsProcessing()) {
            img = 'fa-solid fa-stop-circle extensionsMenuExtensionButton';
        } else {
            img = 'fa-solid fa-circle-play extensionsMenuExtensionButton';
        }
        $('#tts_media_control').attr('class', img);
    } else {
        $('#ttsExtensionMenuItem').hide();
    }
}

function onAudioControlClicked() {
    audioElement.src = '/sounds/silence.mp3';
    let context = getContext();
    // Not pausing, doing a full stop to anything TTS is doing. Better UX as pause is not as useful
    if (!audioElement.paused || isTtsProcessing()) {
        resetTtsPlayback();
    } else if (context?.chat?.length > 0) {
        // Default play behavior if not processing or playing is to play the last message.
        const id = context.chat.length - 1;
        processAndQueueTtsMessage(context.chat[id], id, { manual: true });
    }
    updateUiAudioPlayState();
}

function addAudioControl() {
    $('#tts_wand_container').append(applyLocale(`
        <div id="ttsExtensionMenuItem" class="list-group-item flex-container flexGap5">
            <div id="tts_media_control" class="extensionsMenuExtensionButton "/></div>
            <span data-i18n="TTS Playback">TTS Playback</span>
        </div>`));
    $('#tts_wand_container').append(applyLocale(`
        <div id="ttsExtensionNarrateAll" class="list-group-item flex-container flexGap5">
            <div class="extensionsMenuExtensionButton fa-solid fa-radio"></div>
            <span data-i18n="Narrate All Chat">Narrate All Chat</span>
        </div>`));
    $('#ttsExtensionMenuItem').attr('title', t`TTS play/pause`).attr('data-i18n', '[title]TTS play/pause').on('click', onAudioControlClicked);
    $('#ttsExtensionNarrateAll').attr('title', t`Narrate all messages in the current chat. Includes user messages, excludes hidden comments.`).attr('data-i18n', '[title]Narrate all messages in the current chat. Includes user messages, excludes hidden comments.').on('click', playFullConversation);
    updateUiAudioPlayState();
}

function completeCurrentAudioJob() {
    audioQueueProcessorReady = true;
    currentAudioJob = null;
    // updateUiPlayState();
    wrapper.update();
}

/**
 * Accepts an HTTP response containing audio/mpeg data, and puts the data as a Blob() on the queue for playback
 * @param {Response} response
 * @param {string} char
 * @returns {Promise<{audioBlob: Blob|string, mimeType: string}>}
 */
async function addAudioJob(response, char) {
    let audioBlob, mimeType;
    if (typeof response === 'string') {
        audioBlob = response;
        mimeType = '';
    } else {
        audioBlob = await response.blob();
        if (!audioBlob.type.startsWith('audio/')) {
            throw `TTS received HTTP response with invalid data format. Expecting audio/*, got ${audioBlob.type}`;
        }
        mimeType = audioBlob.type;
    }
    audioJobQueue.push({ audioBlob, char });
    console.debug('Pushed audio job to queue.');
    return { audioBlob, mimeType };
}

async function processAudioJobQueue() {
    // Nothing to do, audio not completed, or audio paused - stop processing.
    if (audioJobQueue.length == 0 || !audioQueueProcessorReady || audioPaused) {
        return;
    }
    try {
        audioQueueProcessorReady = false;
        currentAudioJob = audioJobQueue.shift();
        playAudioData(currentAudioJob);
    } catch (error) {
        toastr.error(error.toString());
        console.error(error);
        audioQueueProcessorReady = true;
    }
}

//################//
//  TTS Control   //
//################//

/** @type {TtsMessage[]} */
const ttsJobQueue = [];
/** @type {TtsMessage|null} */
let currentTtsJob = null; // Null if nothing is currently being processed

function completeTtsJob() {
    console.info(`Current TTS job for ${currentTtsJob?.name} completed.`);
    currentTtsJob = null;
}

async function tts(text, voiceId, char, voiceMapKey = null) {
    const messageId = currentTtsJob?.id ?? null;

    await eventSource.emit(event_types.TTS_JOB_STARTED, { messageId, characterName: char, text, voiceId });

    async function processResponse(response) {
        // RVC injection
        if (typeof globalThis.rvcVoiceConversion === 'function' && extension_settings.rvc.enabled)
            response = await globalThis.rvcVoiceConversion(response, char, text);

        const audioResult = await addAudioJob(response, char);
        const eventData = { messageId, characterName: char, text, audio: audioResult.audioBlob, mimeType: audioResult.mimeType };
        await eventSource.emit(event_types.TTS_AUDIO_READY, eventData);
    }

    // voiceMapKey can also include segment qualifiers, e.g. '{char} ("Quotes")'
    let response = await ttsProvider.generateTts(text, voiceId, voiceMapKey);

    // If async generator, process every chunk as it comes in
    if (typeof response[Symbol.asyncIterator] === 'function') {
        for await (const chunk of response) {
            await processResponse(chunk);
        }
    } else {
        await processResponse(response);
    }

    await eventSource.emit(event_types.TTS_JOB_COMPLETE, { messageId, characterName: char });
    completeTtsJob();
}

function parseMessageSegments(text) {
    if (!extension_settings.tts.multi_voice_enabled) {
        return [{ type: 'other', text: text }];
    }

    const segments = [];
    const segmentRegex = /(\*[^*]*?\*)|(".*?")|(\u201C.*?\u201D)|(\u00AB.*?\u00BB)|(\u300C.*?\u300D)|(\u300E.*?\u300F)|(\uFF02.*?\uFF02)/gim;
    let lastIndex = 0;
    let match;

    segmentRegex.lastIndex = 0;

    while ((match = segmentRegex.exec(text)) !== null) {
        // Add other text before this match
        if (match.index > lastIndex) {
            const otherText = text.substring(lastIndex, match.index).trim();
            if (otherText && otherText.length > 0) {
                segments.push({ type: 'other', text: otherText });
            }
        }

        const matchedText = match[0];
        let segmentType = 'other';
        let content = '';

        if (match[1]) {
            // Asterisk content (*action*)
            segmentType = 'action';
            content = matchedText.slice(1, -1);
        } else if (match[2] || match[3] || match[4] || match[5] || match[6] || match[7]) {
            // Various quote types ("dialogue")
            segmentType = 'dialogue';
            content = matchedText.slice(1, -1);
        }

        // Trim and check for actual content
        content = content.trim();
        if (content.length > 0) {
            segments.push({
                type: segmentType,
                text: content,
            });
        }

        lastIndex = match.index + matchedText.length;
    }

    // Add remaining other text after last match
    if (lastIndex < text.length) {
        const otherText = text.substring(lastIndex).trim();
        if (otherText.length > 0) {
            segments.push({ type: 'other', text: otherText });
        }
    }

    // If no segments found and not empty, treat whole text as other text
    if (segments.length === 0 && text.trim().length > 0) {
        segments.push({ type: 'other', text: text.trim() });
    }

    return segments;
}

async function processTtsQueue() {
    // Called each moduleWorker iteration to pull chat messages from queue
    if (currentTtsJob || ttsJobQueue.length <= 0 || audioPaused) {
        return;
    }

    console.debug('New message found, running TTS');
    currentTtsJob = ttsJobQueue.shift();

    if (!ttsProvider) {
        try {
            await ensureCurrentProviderLoaded();
        } catch (error) {
            toastr.error(error.toString());
            console.error(error);
            currentTtsJob = null;
            return;
        }
        if (!ttsProvider) {
            currentTtsJob = null;
            return;
        }
    }

    // Handle segmented jobs that already have processed text
    if (currentTtsJob.segmentType && currentTtsJob.segmentText) {
        const char = currentTtsJob.name;
        const segmentText = currentTtsJob.segmentText;
        const segmentType = currentTtsJob.segmentType;

        console.log(`TTS (${segmentType}): ${segmentText}`);

        try {
            // A voice map initialisation can still be running after a chat switch.
            // Wait for it, so the lookup below does not use the previous chat's voices.
            if (currentInitVoiceMapPromise) {
                await currentInitVoiceMapPromise;
            }

            let voiceMapKey = char;
            let speakerName = null;

            // NPC attribution: wait for in-flight or missing attribution before speaking
            if (extension_settings.tts.npcAttributionEnabled
                && segmentType === 'dialogue'
                && Number.isInteger(currentTtsJob.qIndex)
                && Number.isInteger(currentTtsJob.id)) {
                const ctx = getContext();
                let entry = null;
                try {
                    entry = await ensureAttributionForPlayback(ctx, currentTtsJob.id);
                } catch (err) {
                    console.error(`[tts] NPC attribution wait failed for message ${currentTtsJob.id}`, err);
                    const attributionMap = await loadAttributionMap(ctx);
                    entry = readAttributionFor(ctx, attributionMap, currentTtsJob.id);
                }
                const speaker = entry?.segments?.find(s => s.qIndex === currentTtsJob.qIndex)?.speaker;
                if (typeof speaker === 'string' && speaker.length > 0) {
                    speakerName = speaker;
                }
            }

            const voiceChar = speakerName ?? char;

            // If multi-voice is enabled, modify the voice map key based on segment type
            if (extension_settings.tts.multi_voice_enabled && voiceChar !== DEFAULT_VOICE_MARKER) {
                switch (segmentType) {
                    case 'dialogue':
                        voiceMapKey = `${voiceChar} ("Quotes")`;
                        break;
                    case 'action':
                        voiceMapKey = `${voiceChar} (*Text inside asterisks*)`;
                        break;
                    case 'other':
                    default:
                        voiceMapKey = `${voiceChar} (Other text)`;
                        break;
                }
            } else {
                voiceMapKey = voiceChar;
            }

            const voiceMapEntry = voiceMap[voiceMapKey] === DEFAULT_VOICE_MARKER ? voiceMap[DEFAULT_VOICE_MARKER] : voiceMap[voiceMapKey];
            if (voiceMapEntry === DISABLED_VOICE_MARKER) {
                const storageKey = `tts_disabled_warned_${voiceChar}`;
                if (!accountStorage.getItem(storageKey) || currentTtsJob.manual) {
                    accountStorage.setItem(storageKey, 'true');
                    toastr.info(`TTS voice for ${voiceChar} is disabled.`);
                }
                currentTtsJob = null;
                setTimeout(() => wrapper.update(), 0);
                return;
            }
            if (!voiceMapEntry) {
                throw `${voiceChar} not in voicemap. Configure character in extension settings voice map`;
            }
            const voice = await ttsProvider.getVoice(voiceMapEntry);
            const voiceId = voice.voice_id;
            if (voiceId == null) {
                toastr.error(`Specified voice for ${voiceChar} was not found. Check the TTS extension settings.`);
                throw `Unable to attain voiceId for ${voiceChar}`;
            }
            await tts(segmentText, voiceId, voiceChar, voiceMapKey);
        } catch (error) {
            toastr.error(error.toString());
            console.error(error);
            currentTtsJob = null;
        }
        return;
    }

    // Process unsegmented job (first time processing)
    let text = extension_settings.tts.narrate_translated_only ? (currentTtsJob?.extra?.display_text || currentTtsJob.mes) : currentTtsJob.mes;

    // Substitute macros
    text = substituteParams(text);

    if (extension_settings.tts.skip_codeblocks) {
        text = text.replace(/```.*?```/gs, '').trim();
        text = text.replace(/~~~.*?~~~/gs, '').trim();
    }

    if (extension_settings.tts.skip_tags) {
        text = text.replace(/<.*?>[\s\S]*?<\/.*?>/g, '').trim();
    }

    if (!extension_settings.tts.pass_asterisks) {
        text = extension_settings.tts.narrate_dialogues_only
            ? text.replace(/\*[^*]*?(\*|$)/g, '').trim() // remove asterisks content
            : text.replaceAll('*', '').trim(); // remove just the asterisks
    }

    if (extension_settings.tts.apply_regex && extension_settings.tts.regex_pattern) {
        const regex = regexFromString(extension_settings.tts.regex_pattern);
        if (regex) {
            // Clean up extra spaces that might be left after removal
            text = text.replace(regex, '').replace(/\s+/g, ' ').trim();
        } else {
            console.warn('Invalid regex pattern:', extension_settings.tts.regex_pattern);
        }
    }

    if (extension_settings.tts.narrate_quoted_only) {
        const partJoiner = (ttsProvider?.separator || ' ... ');
        text = joinQuotedBlocks(text, { separator: partJoiner, includeQuotes: true });
    }

    // Remove embedded images
    text = text.replace(/!\[.*?]\([^)]*\)/g, '');

    if (typeof ttsProvider?.processText === 'function') {
        text = await ttsProvider.processText(text);
    }

    // Collapse newlines and spaces into single space
    text = text.replace(/\s+/g, ' ').trim();

    console.log(`TTS: ${text}`);
    const char = currentTtsJob.name;

    // Remove character name from start of the line if power user setting is disabled
    if (char && !power_user.allow_name2_display) {
        const escapedChar = escapeRegex(char);
        text = text.replace(new RegExp(`^${escapedChar}:`, 'gm'), '');
    }

    try {
        if (!text) {
            console.warn('Got empty text in TTS queue job.');
            completeTtsJob();
            return;
        }

        // Parse message into segments if multi-voice is enabled
        const segments = parseMessageSegments(text);

        // Attach whole-message quote indices so the queue path can consult
        // the attribution cache; the quote window is computed from the
        // pre-filter message text (filters must not shift quote order).
        const attributionWindow = Array.isArray(currentTtsJob.paragraphQuotes)
            ? currentTtsJob.paragraphQuotes
            : extractQuoteSegments(currentTtsJob.originalMes ?? currentTtsJob.mes);
        attachQuoteIndices(segments, attributionWindow);

        if (segments.length === 0) {
            console.warn('No valid segments found in text.');
            completeTtsJob();
            return;
        }

        // Add all segments to the queue as separate jobs (in reverse order so they process in correct order)
        for (let i = segments.length - 1; i >= 0; i--) {
            const segmentJob = {
                name: char,
                segmentType: segments[i].type,
                segmentText: segments[i].text,
                qIndex: segments[i].qIndex,
                is_user: currentTtsJob.is_user,
                mes: currentTtsJob.mes,
                originalMes: currentTtsJob.originalMes,
                extra: currentTtsJob.extra,
                id: currentTtsJob.id,
                manual: currentTtsJob.manual,
            };
            ttsJobQueue.unshift(segmentJob);
        }

        // Clear current job so the segmented jobs can be processed
        currentTtsJob = null;
    } catch (error) {
        toastr.error(error.toString());
        console.error(error);
        currentTtsJob = null;
    }
}

/**
 * Extract and join quoted blocks with proper matching pairs and nesting.
 * - Captures outermost quotes and everything inside (including different inner quote styles).
 * - Requires matching opener/closer style (e.g., “ ... ”, 「 ... 」, « ... », etc.).
 * - Ignores incomplete/unclosed quotes (doesn't include them in the result).
 * - Symmetric quotes like "..." and ＂...＂ are supported (not nesting the same symmetric style).
 *
 * @param {string} text - The text to process
 * @param {object} [opts={}] - Optional options object
 * @param {string} [opts.separator=' ... '] - String to join multiple quoted blocks
 * @param {boolean} [opts.includeQuotes=true] - Keep the quote chars around the captured text
 * @param {boolean} [opts.returnEmptyOnNoQuotes=false] - Return an empty string if no quotes are found
 * @param {Array<[string,string]>} [opts.pairs] - Custom quote pairs; defaults cover EN/DE/FR/JP
 * @returns {string} The joined quoted blocks, or the original text if no quotes found
 */
function joinQuotedBlocks(text, opts = {}) {
    const {
        separator = ' ... ',
        includeQuotes = true,
        returnEmptyOnNoQuotes = false,
        pairs = [
            // typographic doubles
            ['„', '“'],          // DE low-high
            ['“', '”'],          // EN
            ['«', '»'],          // FR open « close »
            ['»', '«'],          // Some locales open »
            // typographic singles
            ['‘', '’'],
            ['‚', '‘'],
            // Japanese corner quotes
            ['「', '」'],
            ['『', '』'],
            // symmetric doubles
            ['"', '"'],
            ['＂', '＂'],
        ],
    } = opts;

    if (!text || typeof text !== 'string') return text;

    const openToClose = Object.fromEntries(pairs);

    const segments = [];
    const stack = []; // [{ opener, expectedClose, start }]
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const top = stack[stack.length - 1];

        // Prefer closing the current open pair if the char matches its expected closer
        if (top && ch === top.expectedClose) {
            const finished = stack.pop();
            if (stack.length === 0) {
                // Only collect outermost quotes (contains all nested content)
                segments.push(text.slice(finished.start, i + 1));
            }
            continue;
        }

        // Otherwise, see if this is a new opener
        if (openToClose[ch]) {
            stack.push({ opener: ch, expectedClose: openToClose[ch], start: i });
            continue;
        }

        // If it's a stray closer that doesn't match current top, ignore
    }

    if (!segments.length) return returnEmptyOnNoQuotes ? '' : text;

    const cleaned = includeQuotes
        ? segments
        : segments.map(s => s.slice(1, -1)); // all defined pairs are single-char quotes

    return cleaned.join(separator);
}

async function playFullConversation() {
    resetTtsPlayback();

    if (!extension_settings.tts.enabled) {
        return toastr.warning(translate('TTS is disabled. Please enable it in the extension settings.'));
    }

    await ensureCurrentProviderLoaded();

    const context = getContext();

    context.chat.forEach((msg, i) => {
        if (!msg.is_system && msg.mes !== '...' && msg.mes !== '') {
            processAndQueueTtsMessage(msg, i, { manual: false });
        }
    });

    if (ttsJobQueue.length === 0) {
        return toastr.info(t`No messages to narrate.`);
    }
}

globalThis.playFullConversation = playFullConversation;

//#############################//
//  Extension UI and Settings  //
//#############################//

function loadSettings() {
    if (Object.keys(extension_settings.tts).length === 0) {
        Object.assign(extension_settings.tts, defaultSettings);
    }
    for (const key in defaultSettings) {
        if (!(key in extension_settings.tts)) {
            extension_settings.tts[key] = defaultSettings[key];
        }
    }
    if (extension_settings.tts.currentProvider === 'Coqui') {
        extension_settings.tts.currentProvider = 'System';
    }
    delete extension_settings.tts.ttsEnabled;
    $('body').toggleClass('tts', extension_settings.tts.enabled);
}

let settingsUi = null;

function setTtsStatus(status, success) {
    settingsUi?.setStatus(String(status ?? ''), success);
}

async function onRefreshClick() {
    const provider = ttsProvider || await ensureCurrentProviderLoaded();
    if (!provider) {
        return;
    }
    Promise.all([
        provider.onRefreshClick(),
        // updateVoiceMap()
    ]).then(() => {
        extension_settings.tts[ttsProviderName] = provider.settings;
        saveSettingsDebounced();
        setTtsStatus('Successfully applied settings', true);
        console.info(`Saved settings ${ttsProviderName} ${JSON.stringify(redactSensitiveFields(provider.settings))}`);
        initVoiceMap();
        updateVoiceMap();
    }).catch(error => {
        toastr.error(error.toString());
        console.error(error);
        setTtsStatus(error, false);
    });
}

function onEnabledChange() {
    updateUiAudioPlayState();
    $('body').toggleClass('tts', extension_settings.tts.enabled);
    if (extension_settings.tts.enabled) {
        void ensureCurrentProviderLoaded().catch((error) => {
            console.error('[tts] Failed to load TTS provider when enabling:', error);
        });
    }
}

/**
 * Sets one narration option (used by providers that need specific text
 * handling, e.g. AllTalk's narrator). Goes through the settings store.
 * @param {string} key
 * @param {boolean} value
 */
export function setTtsNarrationOption(key, value) {
    if (settingsUi) settingsUi.store.set(key, value);
    else extension_settings.tts[key] = Boolean(value);
}

/**
 * Build the voice-map management popup content: one select row per
 * mapped/participant name, an inline add entry, and a per-row remove
 * button for voice-map-owned names (not chat participants).
 * @param {VoiceMapEntry[]} entries current voiceMapEntries
 * @returns {JQuery<HTMLElement>} detached popup content
 */
function buildVoiceMapPopupContent(entries, voiceIds) {
    const content = $('<div id="tts_voicemap_popup">');
    const addRow = $('<div class="tts_voicemap_add">');
    const nameInput = $('<input id="tts_voicemap_add_name" class="text_pole" type="text">')
        .attr('placeholder', translate('Add a speaker name…'));
    const addButton = $('<input id="tts_voicemap_add" class="menu_button" type="button">')
        .attr('value', translate('Add'));
    addRow.append(nameInput, addButton);
    content.append(addRow);

    const rows = $('<div id="tts_voicemap_block">');
    for (const entry of entries) {
        const row = entry.renderRow(voiceIds);
        if (isNpcVoiceMapKey(entry.name)) {
            const removeButton = $('<i class="tts_voicemap_remove fa-solid fa-xmark" role="button"></i>')
                .attr('title', translate('Remove from voice map'));
            row.append(removeButton);
        }
        rows.append(row);
    }
    content.append(rows);
    return content;
}

/**
 * Wire add + change + remove behaviour for the voice-map popup. Changes
 * apply to the live entries; persistence happens through syncVoiceMapFromEntries
 * on close, removal rewrites the provider voiceMap directly.
 */
function wireVoiceMapPopup(content) {
    content.find('.tts_voicemap_block_char select').on('change', () => syncVoiceMapFromEntries());

    // Add/remove rebuild the popup with fresh rows: close the current
    // voice-map popup instance (its complete() runs the close animation
    // and resolves the awaiting openVoiceMapPopup), then reopen.
    const reopenPopup = async () => {
        const current = Popup.util.popups.find(p => p.content?.querySelector?.('#tts_voicemap_popup'));
        if (current) {
            await current.completeCancelled();
        }
        await openVoiceMapPopup(true);
    };

    const onAdd = async () => {
        const name = String(content.find('#tts_voicemap_add_name').val() || '').trim();
        if (!name) {
            toastr.info(translate('Enter a name to add to the voice map.'));
            return;
        }
        const providerName = extension_settings.tts.currentProvider;
        const providerSettings = extension_settings.tts[providerName];
        if (!providerSettings) {
            return;
        }
        const added = await ensureNpcVoiceMapEntries(providerName, [name]);
        if (added.length === 0) {
            toastr.info(translate('That name is already in the voice map.'));
            return;
        }
        content.find('#tts_voicemap_add_name').val('');
        await reopenPopup();
    };
    content.find('#tts_voicemap_add').on('click', onAdd);
    content.find('#tts_voicemap_add_name').on('keydown', async (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            await onAdd();
        }
    });

    content.find('.tts_voicemap_remove').on('click', async function () {
        const rowLabel = $(this).siblings('span').first().text();
        // Multi-voice rows are labelled with the segment suffix
        // ("Quotes" / asterisks / "Other text") while the map keys are
        // matched on the bare name; strip before comparing.
        const nameSpan = rowLabel.includes(' (') ? rowLabel.slice(0, rowLabel.lastIndexOf(' (')) : rowLabel;
        const providerName = extension_settings.tts.currentProvider;
        const providerSettings = extension_settings.tts[providerName];
        if (!providerSettings || !providerSettings.voiceMap || typeof providerSettings.voiceMap !== 'object') {
            return;
        }
        for (const key of Object.keys(providerSettings.voiceMap)) {
            const bareName = key.includes(' (') ? key.slice(0, key.lastIndexOf(' (')) : key;
            if (bareName === nameSpan) {
                delete providerSettings.voiceMap[key];
            }
        }
        // Entries are the popup's source of truth: dropping the key only
        // from provider settings would be undone at close, when
        // syncVoiceMapFromEntries writes every live entry back. Match on
        // the bare name so multi-voice segment rows go too — same
        // stripping the delete loop above uses.
        voiceMapEntries = voiceMapEntries.filter(entry => {
            const bareName = entry.name.includes(' (') ? entry.name.slice(0, entry.name.lastIndexOf(' (')) : entry.name;
            return bareName !== nameSpan;
        });
        saveSettingsDebounced();
        await reopenPopup();
    });
}

/**
 * Sync the module-level voiceMap + persisted provider voiceMap from the
 * popup's live entries (select changes during the popup session).
 */
function syncVoiceMapFromEntries() {
    const tempVoiceMap = {};
    for (const voice of voiceMapEntries) {
        if (voice.voiceId === null || voice.voiceId === undefined) {
            continue;
        }
        tempVoiceMap[voice.name] = voice.voiceId;
    }
    voiceMap = tempVoiceMap;
    if (!extension_settings.tts[ttsProviderName].voiceMap || typeof extension_settings.tts[ttsProviderName].voiceMap !== 'object') {
        extension_settings.tts[ttsProviderName].voiceMap = {};
    }
    // The popup lists exactly what the runtime map uses, so assign wholesale.
    Object.assign(extension_settings.tts[ttsProviderName].voiceMap, voiceMap);
    saveSettingsDebounced();
}

/**
 * Open the voice-map management popup. All rows (participants +
 * voiceMap-configured names) render here instead of inline in the
 * settings panel, keeping the panel light no matter how many names
 * accumulate.
 * @param {boolean} reopen skip initVoiceMap (already fresh in this session)
 */
async function openVoiceMapPopup(reopen = false) {
    const provider = await ensureCurrentProviderLoaded();
    if (!provider) {
        return;
    }
    if (!reopen) {
        await initVoiceMap();
    }
    let voiceIds = [];
    try {
        voiceIds = await provider.fetchTtsVoiceObjects();
    } catch {
        toastr.error(t`TTS Provider failed to return voice ids.`);
    }
    const content = buildVoiceMapPopupContent(voiceMapEntries, voiceIds);
    wireVoiceMapPopup(content);
    await callGenericPopup(content, POPUP_TYPE.TEXT, '', {
        okButton: translate('Done'),
        allowVerticalScrolling: true,
        wide: true,
        animation: 'none',
        onClosing: () => {
            syncVoiceMapFromEntries();
            return true;
        },
    });
    // Drop stale select references after the popup DOM is gone.
    voiceMapEntries.forEach(entry => { entry.selectElement = null; });
}

async function onVoicemapManageClick() {
    await openVoiceMapPopup();
}

//##############//
// TTS Provider //
//##############//

function disposeActiveTtsProvider() {
    if (typeof ttsProvider?.dispose === 'function') {
        ttsProvider.dispose();
    }
    ttsProvider = undefined;
    ttsProviderName = undefined;
}

async function loadTtsProvider(provider) {
    const loadSeq = ++providerLoadSeq;
    disposeActiveTtsProvider();
    // Clear the current config and add new config
    $('#tts_provider_settings').html('');

    if (!provider) {
        return undefined;
    }

    // The provider of an extension may not be registered yet, or its extension may be gone
    if (!providerRegistry.has(provider)) {
        showProviderUnavailable(provider);
        settingsUi?.refresh();
        return undefined;
    }

    extension_settings.tts.currentProvider = provider;
    loadingProviderName = provider;

    const task = (async () => {
        let ProviderClass;
        try {
            ProviderClass = await providerRegistry.resolve(provider);
        } catch (error) {
            if (loadSeq === providerLoadSeq) {
                const detail = error?.message || String(error);
                setTtsStatus(`Failed to load TTS provider "${provider}": ${detail}`, false);
                console.error(`[tts] Failed to load TTS provider "${provider}":`, error);
                toastr.error(`Failed to load TTS provider "${provider}": ${detail}`);
                settingsUi?.refresh();
            }
            throw error;
        }

        if (loadSeq !== providerLoadSeq) {
            return undefined;
        }

        if (!ProviderClass) {
            showProviderUnavailable(provider);
            settingsUi?.refresh();
            return undefined;
        }

        // Init provider references
        const instance = new ProviderClass();
        ttsProviderName = provider;
        ttsProvider = instance;
        // Drop a message from an earlier load, e.g. while the provider's extension was not registered yet
        setTtsStatus('', true);

        // Init provider settings
        $('#tts_provider_settings').append(ttsProvider.settingsHtml);
        if (!(ttsProviderName in extension_settings.tts)) {
            console.warn(`Provider ${ttsProviderName} not in Extension Settings, initiatilizing provider in settings`);
            extension_settings.tts[ttsProviderName] = {};
        }
        await ttsProvider.loadSettings(extension_settings.tts[ttsProviderName]);
        if (loadSeq !== providerLoadSeq) {
            if (ttsProvider === instance) {
                disposeActiveTtsProvider();
            } else if (typeof instance.dispose === 'function') {
                instance.dispose();
            }
            return undefined;
        }
        await initVoiceMap();
        if (loadSeq !== providerLoadSeq) {
            return undefined;
        }
        settingsUi?.refresh();
        return ttsProvider;
    })();

    currentProviderLoadPromise = task;
    try {
        return await task;
    } finally {
        if (currentProviderLoadPromise === task) {
            currentProviderLoadPromise = null;
            loadingProviderName = null;
        }
    }
}

async function ensureCurrentProviderLoaded() {
    const target = extension_settings.tts.currentProvider;
    if (!target) {
        return null;
    }
    if (ttsProvider && ttsProviderName === target && !currentProviderLoadPromise) {
        return ttsProvider;
    }
    if (currentProviderLoadPromise && loadingProviderName === target) {
        await currentProviderLoadPromise;
        return ttsProvider ?? null;
    }
    await loadTtsProvider(target);
    return ttsProvider ?? null;
}

function onTtsProviderChange(provider) {
    void loadTtsProvider(provider).catch((error) => {
        console.error(`[tts] Failed to switch TTS provider to "${provider}":`, error);
    });
}

// Ensure that TTS provider settings are saved to extension settings.
export function saveTtsProviderSettings() {
    extension_settings.tts[ttsProviderName] = ttsProvider.settings;
    updateVoiceMap();
    saveSettingsDebounced();
    console.info(`Saved settings ${ttsProviderName} ${JSON.stringify(redactSensitiveFields(ttsProvider.settings))}`);
}


//###################//
// voiceMap Handling //
//###################//

/**
 * Bounded wait for a voice map re-initialisation.
 *
 * Chat change listeners run one after another, so this wait delays the whole chat switch when a
 * provider is slow or unreachable. Keep it short: the initialisation keeps running afterwards,
 * and narration waits for it before looking up a voice.
 */
const VOICE_MAP_INIT_TIMEOUT = 3000;

/**
 * Waits for an in-flight voice map initialisation, bounded so an unresponsive provider cannot
 * hang a chat switch forever.
 * @param {Promise<void>} voiceMapInit Promise returned by initVoiceMap()
 * @returns {Promise<boolean>} True when the initialisation completed within the timeout
 */
async function waitForVoiceMapInit(voiceMapInit) {
    const completed = voiceMapInit.then(() => true);
    const timedOut = delay(VOICE_MAP_INIT_TIMEOUT).then(() => false);
    return Promise.race([completed, timedOut]);
}

async function onChatChanged() {
    await onGenerationEnded();
    resetTtsPlayback();
    const voiceMapInit = initVoiceMap();
    if (!await waitForVoiceMapInit(voiceMapInit)) {
        console.warn(`TTS: voice map initialisation exceeded ${VOICE_MAP_INIT_TIMEOUT}ms, it continues in the background`);
    }
    lastMessage = null;
    if (extension_settings.tts.npcAttributionEnabled) {
        for (let i = 0; i < getContext().chat.length; i++) {
            decorateMessageWithPlayButtons(i);
        }
    }
}

async function onMessageEvent(messageId, lastCharIndex) {
    // If TTS is disabled, do nothing
    if (!extension_settings.tts.enabled) {
        return;
    }

    // Auto generation is disabled
    if (!extension_settings.tts.auto_generation) {
        return;
    }

    const context = getContext();

    // no characters or group selected
    if (!context.groupId && context.characterId === undefined) {
        return;
    }

    // Chat changed
    if (context.chatId !== lastChatId) {
        lastChatId = context.chatId;
        lastMessageHash = getStringHash(context.chat[messageId]?.mes ?? '');

        // Force to speak on the first message in the new chat
        if (context.chat.length === 1) {
            lastMessageHash = -1;
        }
    }

    // clone message object, as things go haywire if message object is altered below (it's passed by reference)
    /** @type {TtsMessage} */
    const message = structuredClone(context.chat[messageId]);
    const hashNew = getStringHash(message?.mes ?? '');

    // Ignore prompt-hidden messages
    if (message.is_system) {
        return;
    }

    // if no new messages, or same message, or same message hash, do nothing
    if (hashNew === lastMessageHash) {
        return;
    }

    // if we only want to process part of the message
    if (lastCharIndex) {
        message.mes = message.mes.substring(0, lastCharIndex);
    }

    const isLastMessageInCurrent = () =>
        lastMessage &&
        typeof lastMessage === 'object' &&
        message.swipe_id === lastMessage.swipe_id &&
        message.name === lastMessage.name &&
        message.is_user === lastMessage.is_user &&
        message.mes.indexOf(lastMessage.mes) !== -1;

    // if last message within current message, message got extended. only send diff to TTS.
    if (isLastMessageInCurrent()) {
        const tmp = structuredClone(message);
        message.mes = message.mes.replace(lastMessage.mes, '');
        lastMessage = tmp;
    } else {
        lastMessage = structuredClone(message);
    }

    // We're currently swiping. Don't generate voice
    if (!message || message.mes === '...' || message.mes === '') {
        return;
    }

    // Don't generate if message doesn't have a display text
    if (extension_settings.tts.narrate_translated_only && !(message?.extra?.display_text)) {
        return;
    }

    // Don't generate if message is a user message and user message narration is disabled
    if (message.is_user && !extension_settings.tts.narrate_user) {
        return;
    }

    // New messages, add new chat to history
    lastMessageHash = hashNew;
    lastChatId = context.chatId;

    console.debug(`Adding message from ${message.name} for TTS processing: "${message.mes}"`);

    if (extension_settings.tts.periodic_auto_generation && isStreamingEnabled()) {
        message.id = messageId;
        ttsJobQueue.push(message);
    } else {
        processAndQueueTtsMessage(message, messageId, { manual: false });
    }
}

async function onMessageDeleted() {
    const context = getContext();

    // update internal references to new last message
    lastChatId = context.chatId;

    // compare against lastMessageHash. If it's the same, we did not delete the last chat item, so no need to reset tts queue
    const messageHash = getStringHash((context.chat.length && context.chat[context.chat.length - 1].mes) ?? '');
    if (messageHash === lastMessageHash) {
        return;
    }
    lastMessageHash = messageHash;
    lastMessage = context.chat.length ? structuredClone(context.chat[context.chat.length - 1]) : null;

    // stop any tts playback since message might not exist anymore
    resetTtsPlayback();
}

async function onGenerationStarted(generationType, _args, isDryRun) {
    // If dry running or quiet mode, do nothing
    if (isDryRun || ['quiet', 'impersonate'].includes(generationType)) {
        return;
    }

    // If TTS is disabled, do nothing
    if (!extension_settings.tts.enabled) {
        return;
    }

    // Auto generation is disabled
    if (!extension_settings.tts.auto_generation) {
        return;
    }

    // Periodic auto generation is disabled
    if (!extension_settings.tts.periodic_auto_generation) {
        return;
    }

    // If the reply is not being streamed
    if (!isStreamingEnabled()) {
        return;
    }

    // start the timer
    if (!periodicMessageGenerationTimer) {
        periodicMessageGenerationTimer = setInterval(onPeriodicMessageGenerationTick, UPDATE_INTERVAL);
    }
}

async function onGenerationEnded() {
    if (periodicMessageGenerationTimer) {
        clearInterval(periodicMessageGenerationTimer);
        periodicMessageGenerationTimer = null;
    }
    lastPositionOfParagraphEnd = -1;
}

async function onPeriodicMessageGenerationTick() {
    const context = getContext();

    // no characters or group selected
    if (!context.groupId && context.characterId === undefined) {
        return;
    }

    const lastMessageId = context.chat.length - 1;

    // the last message was from the user
    if (context.chat[lastMessageId].is_user) {
        return;
    }

    const lastMessage = structuredClone(context.chat[lastMessageId]);
    const lastMessageText = lastMessage?.mes ?? '';

    // look for double ending lines which should indicate the end of a paragraph
    let newLastPositionOfParagraphEnd = lastMessageText
        .indexOf('\n\n', lastPositionOfParagraphEnd + 1);
    // if not found, look for a single ending line which should indicate the end of a paragraph
    if (newLastPositionOfParagraphEnd === -1) {
        newLastPositionOfParagraphEnd = lastMessageText
            .indexOf('\n', lastPositionOfParagraphEnd + 1);
    }

    // send the message to the tts module if we found the new end of a paragraph
    if (newLastPositionOfParagraphEnd > -1) {
        onMessageEvent(lastMessageId, newLastPositionOfParagraphEnd);

        if (periodicMessageGenerationTimer) {
            lastPositionOfParagraphEnd = newLastPositionOfParagraphEnd;
        }
    }
}

/**
 * Get characters in current chat
 * @param {boolean} unrestricted - If true, will include all characters in voiceMapEntries, even if they are not in the current chat.
 * @returns {string[]} - Array of character names
 */
export function getCharacters(unrestricted) {
    const context = getContext();

    if (unrestricted) {
        const names = context.characters.map(char => char.name);
        names.unshift(DEFAULT_VOICE_MARKER);
        return names.filter(onlyUnique);
    }

    let characters = [];
    if (context.groupId === null) {
        // Single char chat
        characters.push(DEFAULT_VOICE_MARKER);
        characters.push(context.name1);
        characters.push(context.name2);
    } else {
        // Group chat
        characters.push(DEFAULT_VOICE_MARKER);
        characters.push(context.name1);
        const group = context.groups.find(group => context.groupId == group.id);
        for (let member of group.members) {
            const character = context.characters.find(char => char.avatar == member);
            if (character) {
                characters.push(character?.data?.name ?? character.name);
            }
        }
    }
    characters = characters.filter(onlyUnique);

    // Merge NPC names discovered by attribution (they live in the
    // provider voiceMap but are not chat participants) so the settings
    // panel renders a select row for each; the multi-voice expansion
    // below then generates their segment keys naturally.
    const providerVoiceMap = extension_settings.tts[ttsProviderName]?.voiceMap;
    if (providerVoiceMap && typeof providerVoiceMap === 'object' && !Array.isArray(providerVoiceMap)) {
        for (const key of Object.keys(providerVoiceMap)) {
            const bareName = key.includes(' (') ? key.slice(0, key.lastIndexOf(' (')) : key;
            if (bareName && bareName !== DEFAULT_VOICE_MARKER && !characters.includes(bareName)) {
                characters.push(bareName);
            }
        }
        characters = characters.filter(onlyUnique);
    }

    // If multi-voice is enabled, expand characters to include segment types
    if (extension_settings.tts.multi_voice_enabled) {
        const expandedCharacters = [];
        for (const char of characters) {
            if (char === DEFAULT_VOICE_MARKER || isSystemVoiceAlias(char)) {
                expandedCharacters.push(char);
            } else {
                expandedCharacters.push(`${char} ("Quotes")`);
                expandedCharacters.push(`${char} (*Text inside asterisks*)`);
                expandedCharacters.push(`${char} (Other text)`);
            }
        }
        return expandedCharacters;
    }

    return characters;
}

/**
 * Whether a voice-map key names a speaker that is not a chat participant
 * (i.e. an NPC added manually or discovered by the attribution pass).
 * Multi-voice segment suffixes ("Quotes" / asterisks / "Other text") are
 * stripped before matching.
 * @param {string} key voiceMap key, possibly with a multi-voice suffix
 * @returns {boolean}
 */
export function isNpcVoiceMapKey(key) {
    if (typeof key !== 'string' || key.length === 0 || key === DEFAULT_VOICE_MARKER) {
        return false;
    }
    const bareName = key.includes(' (') ? key.slice(0, key.lastIndexOf(' (')) : key;
    if (bareName === DEFAULT_VOICE_MARKER || isSystemVoiceAlias(bareName)) {
        return false;
    }
    const context = getContext();
    const participants = [];
    participants.push(context.name1);
    if (context.groupId === null) {
        participants.push(context.name2);
    } else {
        const group = context.groups?.find(group => context.groupId == group.id);
        for (const member of group?.members ?? []) {
            const character = (context.characters ?? []).find(char => char.avatar == member);
            if (character) {
                participants.push(character?.data?.name ?? character.name);
            }
        }
    }
    return !participants.includes(bareName);
}

export function sanitizeId(input) {
    // Remove any non-alphanumeric characters except underscore (_) and hyphen (-)
    let sanitized = encodeURIComponent(input).replace(/[^a-zA-Z0-9-_]/g, '');

    // Ensure first character is always a letter
    if (!/^[a-zA-Z]/.test(sanitized)) {
        sanitized = 'element_' + sanitized;
    }

    return sanitized;
}

function parseVoiceMap(voiceMapString) {
    let parsedVoiceMap = {};
    for (const [charName, voiceId] of voiceMapString
        .split(',')
        .map(s => s.split(':'))) {
        if (charName && voiceId) {
            parsedVoiceMap[charName.trim()] = voiceId.trim();
        }
    }
    return parsedVoiceMap;
}


/**
 * Rebuild the runtime voiceMap from current voiceMapEntries and persist
 * it into the provider settings.
 */
function updateVoiceMap() {
    const tempVoiceMap = {};
    for (const voice of voiceMapEntries) {
        if (voice.voiceId === null) {
            continue;
        }
        tempVoiceMap[voice.name] = voice.voiceId;
    }
    if (Object.keys(tempVoiceMap).length !== 0) {
        voiceMap = tempVoiceMap;
        console.log(`Voicemap updated to ${JSON.stringify(voiceMap)}`);
    }
    if (!extension_settings.tts[ttsProviderName].voiceMap) {
        extension_settings.tts[ttsProviderName].voiceMap = {};
    }
    Object.assign(extension_settings.tts[ttsProviderName].voiceMap, voiceMap);
    saveSettingsDebounced();
}

class VoiceMapEntry {
    name;
    voiceId;
    selectElement;
    constructor(name, voiceId = DEFAULT_VOICE_MARKER) {
        this.name = name;
        this.voiceId = voiceId;
        this.selectElement = null;
    }

    renderRow(voiceIds) {
        const sanitizedName = sanitizeId(this.name);
        const rowEl = document.createElement('div');
        rowEl.className = 'tts_voicemap_block_char';

        const nameEl = document.createElement('span');
        nameEl.className = 'tts_voicemap_char_name';
        nameEl.id = `tts_voicemap_char_${sanitizedName}`;
        nameEl.textContent = String(this.name ?? '');
        rowEl.appendChild(nameEl);

        if (isNpcVoiceMapKey(this.name)) {
            const npcTag = document.createElement('span');
            npcTag.className = 'tts_voicemap_npc_tag';
            npcTag.title = translate('NPC voice');
            npcTag.textContent = translate('NPC');
            rowEl.appendChild(npcTag);
        }

        const selectEl = document.createElement('select');
        selectEl.id = `tts_voicemap_char_${sanitizedName}_voice`;
        const baseMarkers = this.name === DEFAULT_VOICE_MARKER
            ? [DISABLED_VOICE_MARKER]
            : [DEFAULT_VOICE_MARKER, DISABLED_VOICE_MARKER];
        for (const marker of baseMarkers) {
            const opt = document.createElement('option');
            opt.textContent = marker;
            opt.value = marker;
            selectEl.appendChild(opt);
        }
        rowEl.appendChild(selectEl);
        const row = $(rowEl);

        // Populate voice ID select list
        for (const voiceId of voiceIds) {
            const option = document.createElement('option');
            option.innerText = voiceId.name;
            option.value = voiceId.name;
            row.find('select').append(option);
        }

        this.selectElement = row.find('select');
        this.selectElement.on('change', () => this.onSelectChange());
        this.selectElement.val(this.voiceId);
        return row;
    }

    onSelectChange() {
        this.voiceId = this.selectElement.find(':selected').val();
    }
}

/**
 * Init voiceMapEntries for character select list.
 * If an initialization is already in progress, it returns the existing Promise instead of starting a new one.
 * @param {boolean} unrestricted - If true, will include all characters in voiceMapEntries, even if they are not in the current chat.
 * @returns {Promise} A promise that resolves when the initialization is complete.
 */
export async function initVoiceMap(unrestricted = false) {
    // Preventing parallel execution
    if (currentInitVoiceMapPromise) {
        return currentInitVoiceMapPromise;
    }

    currentInitVoiceMapPromise = (async () => {
        const initialChatId = getCurrentChatId();
        try {
            await initVoiceMapInternal(unrestricted);
        } finally {
            currentInitVoiceMapPromise = null;
        }
        const currentChatId = getCurrentChatId();

        if (initialChatId !== currentChatId) {
            // Chat changed during initialization, reinitialize
            await initVoiceMap(unrestricted);
        }
    })();

    return currentInitVoiceMapPromise;
}

/**
 * Init voiceMapEntries for character select list.
 * @param {boolean} unrestricted - If true, will include all characters in voiceMapEntries, even if they are not in the current chat.
 */
async function initVoiceMapInternal(unrestricted) {
    // No provider is loaded, e.g. its extension is missing. The status line already says so.
    if (!ttsProvider) {
        return;
    }

    // Voice-map entries are user configuration, not playback state: the
    // Manage voices popup renders them on demand, so they must be built
    // even while TTS is off or the provider is unreachable. Readiness
    // only drives the status indicator; it used to gate this build when
    // the panel rendered voice selects inline, but those now live in the
    // popup (see openVoiceMapPopup).
    const enabled = Boolean(extension_settings.tts.enabled);
    if (enabled) {
        // Keep errors inside extension UI rather than toastr. Toastr errors for TTS are annoying.
        try {
            await ttsProvider.checkReady();
            setTtsStatus('TTS Provider Loaded', true);
        } catch (error) {
            const message = `TTS Provider not ready. ${error}`;
            setTtsStatus(message, false);
        }
    }

    // Clear existing voiceMap state
    voiceMapEntries = [];

    // Get characters in current chat
    const characters = getCharacters(unrestricted);

    // Get saved voicemap from provider settings, handling new and old representations
    let voiceMapFromSettings = {};
    if ('voiceMap' in extension_settings.tts[ttsProviderName]) {
        // Handle previous representation
        if (typeof extension_settings.tts[ttsProviderName].voiceMap === 'string') {
            voiceMapFromSettings = parseVoiceMap(extension_settings.tts[ttsProviderName].voiceMap);
            // Handle new representation
        } else if (typeof extension_settings.tts[ttsProviderName].voiceMap === 'object') {
            voiceMapFromSettings = extension_settings.tts[ttsProviderName].voiceMap;
        }
    }

    // Build entries from chat participants + voiceMap keys. Rows are not
    // rendered inline — the Manage voices popup renders them on demand,
    // so the settings panel stays light no matter how many names exist.
    for (const character of characters) {
        if (isSystemVoiceAlias(character)) {
            continue;
        }
        // Check provider settings for voiceIds
        let voiceId;
        if (character in voiceMapFromSettings) {
            voiceId = voiceMapFromSettings[character];
        } else if (character === DEFAULT_VOICE_MARKER) {
            voiceId = DISABLED_VOICE_MARKER;
        } else {
            voiceId = DEFAULT_VOICE_MARKER;
        }
        const voiceMapEntry = new VoiceMapEntry(character, voiceId);
        voiceMapEntries.push(voiceMapEntry);
    }
    updateVoiceMap();
}

export function getRuntimeVoiceMap() {
    return voiceMap;
}

export function enqueueSegmentPlayback(name, segmentText, message, messageId) {
    resetTtsPlayback();
    ttsJobQueue.push({
        name,
        segmentType: 'dialogue',
        segmentText,
        is_user: message.is_user,
        mes: message.mes,
        extra: message.extra,
        id: messageId,
        manual: true,
    });
    wrapper.update();
}

export async function init() {
    loadSettings();
    settingsUi = createTtsSettingsUi({
        getSettings: () => extension_settings.tts,
        getContext,
        saveSettings: saveSettingsDebounced,
        providerNames: () => providerRegistry.listNames(),
        onProviderChange: onTtsProviderChange,
        onEnabledChange,
        onMultiVoiceChange: () => {
            void ensureCurrentProviderLoaded()
                .then(() => initVoiceMap())
                .catch((error) => {
                    console.error('[tts] Failed to refresh voice map after multi-voice toggle:', error);
                });
        },
        onReload: onRefreshClick,
        onShowVoices: onTtsVoicesClick,
        onManageVoices: onVoicemapManageClick,
        onSettingsReveal: () => {
            void ensureCurrentProviderLoaded().catch((error) => {
                console.error('[tts] Failed to load TTS provider for settings panel:', error);
            });
        },
    });
    settingsUi.mount('#tts_container');
    const isGoogleNativeActive = () => ttsProviderName === 'Google Gemini TTS' && Boolean(ttsProvider);
    const syncTtsBindings = ({ chatConn, preset }) => {
        const tts = extension_settings.tts;
        if (!tts || typeof tts !== 'object') return;
        let mutated = false;
        let googleMutated = false;
        if (chatConn) {
            if (syncNamedBinding(tts, 'npcAttributionApiPresetName', chatConn.matcher, chatConn.nextValue)) {
                mutated = true;
            }
            const googleSettings = tts['Google Gemini TTS'];
            if (syncNamedBinding(googleSettings, 'connectionProfile', chatConn.matcher, chatConn.nextValue)) {
                mutated = true;
                googleMutated = true;
            }
            if (isGoogleNativeActive() && ttsProvider.settings !== googleSettings) {
                if (syncNamedBinding(ttsProvider.settings, 'connectionProfile', chatConn.matcher, chatConn.nextValue)) {
                    mutated = true;
                    googleMutated = true;
                }
            }
        }
        if (preset) {
            if (syncNamedBinding(tts, 'npcAttributionPresetName', preset.matcher, preset.nextValue)) {
                mutated = true;
            }
        }
        if (!mutated) return;
        saveSettingsDebounced();
        settingsUi.refresh();
        if (googleMutated && isGoogleNativeActive()) {
            ttsProvider.renderConnectionProfileSelect?.();
            ttsProvider.renderConnStatus?.();
        }
    };
    subscribeBindingLifecycle(eventSource, event_types, {
        onChatConnectionRenamed: ({ oldName, newName }) => syncTtsBindings({ chatConn: { matcher: oldName, nextValue: newName } }),
        onPresetRenamed: ({ oldName, newName }) => syncTtsBindings({ preset: { matcher: oldName, nextValue: newName } }),
    });
    $(document).on('click', '.mes_narrate', onNarrateOneMessage);
    if (extension_settings.tts.enabled) {
        void loadTtsProvider(extension_settings.tts.currentProvider).catch((error) => {
            console.error('[tts] Failed to load initial TTS provider:', error);
        });
    }
    addAudioControl(); // Depends on Extension Controls
    setInterval(wrapper.update.bind(wrapper), UPDATE_INTERVAL); // Init depends on all the things
    eventSource.on(event_types.MESSAGE_SWIPED, resetTtsPlayback);
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);
    eventSource.on(event_types.GROUP_UPDATED, onChatChanged);
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    eventSource.on(event_types.GENERATION_ENDED, onGenerationEnded);
    eventSource.makeLast(event_types.CHARACTER_MESSAGE_RENDERED, (messageId) => onMessageEvent(messageId));
    eventSource.makeLast(event_types.USER_MESSAGE_RENDERED, (messageId) => onMessageEvent(messageId));
    // NPC attribution: parse after the existing narration handler (makeLast
    // chain appends after the one registered above for onMessageEvent).
    eventSource.makeLast(event_types.CHARACTER_MESSAGE_RENDERED, (messageId) => {
        if (!extension_settings.tts.npcAttributionEnabled || !extension_settings.tts.enabled) return;
        parseAndCacheAttribution(getContext(), messageId).catch((error) => {
            console.warn(`[tts] NPC attribution parse failed for message ${messageId}`, error);
        });
    });
    // NPC attribution: decorate rendered character messages with per-quote
    // play buttons (after the parse-triggering makeLast handler above).
    eventSource.makeLast(event_types.CHARACTER_MESSAGE_RENDERED, (messageId) => {
        if (!extension_settings.tts.npcAttributionEnabled) return;
        decorateMessageWithPlayButtons(messageId);
    });
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'speak',
        callback: async (args, value) => {
            await onNarrateText(args, value);
            return '';
        },
        aliases: ['narrate', 'tts'],
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'voice',
                description: 'character voice name',
                typeList: [ARGUMENT_TYPE.STRING],
                isRequired: false,
                enumProvider: () => Object.keys(voiceMap).map(voiceName => new SlashCommandEnumValue(voiceName, null, enumTypes.enum, enumIcons.voice)),
            }),
        ],
        unnamedArgumentList: [
            new SlashCommandArgument(
                'text', [ARGUMENT_TYPE.STRING], true,
            ),
        ],
        helpString: `
            <div>
                Narrate any text using currently selected character's voice.
            </div>
            <div>
                Use <code>voice="Character Name"</code> argument to set other voice from the voice map.
            </div>
            <div>
                <strong>Example:</strong>
                <ul>
                    <li>
                        <pre><code>/speak voice="Donald Duck" Quack!</code></pre>
                    </li>
                </ul>
            </div>
        `,
    }));

    document.body.appendChild(audioElement);
}
