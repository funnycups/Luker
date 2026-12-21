// SPDX-License-Identifier: AGPL-3.0-or-later

import { name1, name2 } from '../state/chat-session-store.js';
import { main_api } from '../state/generation-runtime-store.js';

export function createResponseExtractor(host) {
    /**
     * Gets the generation endpoint URL for the specified API.
     * @param {string} api API name
     * @returns {string} Generation URL
     * @throws {Error} If the API is unknown
     */
    function getGenerateUrl(api) {
        switch (api) {
            case 'kobold':
                return '/api/backends/kobold/generate';
            case 'koboldhorde':
                return '/api/backends/koboldhorde/generate';
            case 'textgenerationwebui':
                return '/api/backends/text-completions/generate';
            case 'novel':
                return '/api/novelai/generate';
            default:
                throw new Error(`Unknown API: ${api}`);
        }
    }

    function extractTitleFromData(data) {
        if (main_api == 'koboldhorde') {
            return data.workerName;
        }

        return undefined;
    }

    /**
     * Extracts the image from the response data.
     * @param {object} data Response data
     * @param {object} [options] Extraction options
     * @param {string} [options.mainApi] Main API to use
     * @param {string} [options.chatCompletionSource] Chat completion source
     * @returns {string[]} Extracted images or empty array
     */
    function extractImagesFromData(data, { mainApi = null } = {}) {
        const { isDataURL } = host;
        if ((mainApi ?? main_api) !== 'openai') {
            return [];
        }

        const candidates = [];
        const pushImageUrl = (entry) => {
            if (!entry || typeof entry !== 'object') return;
            if (entry.type !== 'image_url') return;
            const url = typeof entry.image_url === 'string'
                ? entry.image_url
                : entry.image_url?.url;
            if (typeof url === 'string' && url.length > 0) {
                candidates.push(url);
            }
        };

        const geminiPartLists = [
            data?.responseContent?.parts,
            data?.candidates?.[0]?.content?.parts,
        ];
        for (const parts of geminiPartLists) {
            if (!Array.isArray(parts)) continue;
            for (const part of parts) {
                if (part?.inlineData && !part.thought && part.inlineData.mimeType && part.inlineData.data) {
                    candidates.push(`data:${part.inlineData.mimeType};base64,${part.inlineData.data}`);
                }
            }
        }

        const choiceMessage = data?.choices?.[0]?.message;
        if (Array.isArray(choiceMessage?.images)) {
            for (const item of choiceMessage.images) {
                pushImageUrl(item);
            }
        }
        if (Array.isArray(choiceMessage?.content)) {
            for (const part of choiceMessage.content) {
                pushImageUrl(part);
            }
        }

        const uniqueSafeUrls = [];
        const seen = new Set();
        for (const url of candidates) {
            if (!isDataURL(url) || seen.has(url)) continue;
            seen.add(url);
            uniqueSafeUrls.push(url);
        }
        return uniqueSafeUrls;
    }

    /**
     * parseAndSaveLogprobs receives the full data response for a non-streaming
     * generation, parses logprobs for all tokens in the message, and saves them
     * to the currently active message.
     * @param {object} data - response data containing all tokens/logprobs
     * @param {string} continueFrom - for 'continue' generations, the prompt
     */
    function parseAndSaveLogprobs(data, continueFrom) {
        /** @type {import('../logprobs.js').TokenLogprobs[] | null} */
        let logprobs = null;
        const { textgen_types } = host;

        switch (main_api) {
            case 'novel':
                // parser only handles one token/logprob pair at a time
                logprobs = data.logprobs?.map(host.parseNovelAILogprobs) || null;
                break;
            case 'openai':
                // Chat completion APIs handle logprobs earlier in the request path;
                // `data` here is just the message text without logprobs.
                return;
            case 'textgenerationwebui':
                switch (host.getTextgenSettings().type) {
                    case textgen_types.LLAMACPP: {
                        logprobs = data?.completion_probabilities?.map(x => host.parseTextgenLogprobs(x.content, [x])) || null;
                    } break;
                    case textgen_types.KOBOLDCPP:
                    case textgen_types.VLLM:
                    case textgen_types.INFERMATICAI:
                    case textgen_types.APHRODITE:
                    case textgen_types.MANCER:
                    case textgen_types.GENERIC:
                    case textgen_types.TABBY: {
                        logprobs = host.parseTabbyLogprobs(data) || null;
                    } break;
                } break;
            default:
                return;
        }

        host.saveLogprobsForActiveMessage(logprobs, continueFrom);
    }

    /**
     * Extracts the message from the response data.
     * @param {object} data Response data
     * @param {string} activeApi If it's set, ignores active API
     * @returns {string} Extracted message
     */
    function extractMessageFromData(data, activeApi = null) {
        function getResult() {
            if (typeof data === 'string') {
                return data;
            }

            switch (activeApi ?? main_api) {
                case 'kobold':
                    return data.results[0].text;
                case 'koboldhorde':
                    return data.text;
                case 'textgenerationwebui':
                    return data.choices?.[0]?.text ?? data.choices?.[0]?.message?.content ?? data.content ?? data.response ?? data[0]?.content ?? '';
                case 'novel':
                    return data.output;
                case 'openai': {
                    const choiceMsg = Array.isArray(data?.choices) ? data.choices[0]?.message : null;
                    if (choiceMsg && typeof choiceMsg === 'object' && Object.hasOwn(choiceMsg, 'content')) {
                        if (typeof choiceMsg.content === 'string' || Array.isArray(choiceMsg.content)) {
                            return choiceMsg.content;
                        }
                        return data?.choices?.[0]?.text ?? '';
                    }
                    const direct = data?.choices?.[0]?.message?.content
                        ?? data?.choices?.[0]?.text
                        ?? (Array.isArray(data?.content) ? data.content.filter(p => p?.type === 'text').map(p => p.text).join('') : undefined)
                        ?? data?.text
                        ?? data?.message?.content?.[0]?.text
                        ?? data?.message?.tool_plan;
                    if (direct !== undefined && direct !== null) {
                        return direct;
                    }
                    if (Array.isArray(data?.candidates?.[0]?.content?.parts)) {
                        return data.candidates[0].content.parts
                            .filter(p => p && !p.thought && typeof p.text === 'string')
                            .map(p => p.text)
                            .join('');
                    }
                    if (Array.isArray(data?.output)) {
                        return data.output
                            .filter(item => item?.type === 'message' && Array.isArray(item.content))
                            .flatMap(item => item.content)
                            .filter(part => part && (part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string')
                            .map(part => part.text)
                            .join('');
                    }
                    return '';
                }
                default:
                    return '';
            }
        }

        const result = getResult();
        return Array.isArray(result) ? result.map(x => x.text).filter(x => x).join('') : result;
    }

    /**
     * Extracts JSON from the response data.
     * @param {object} data Response data
     * @param {object} [options] Extraction options
     * @param {string} [options.mainApi] Main API to use
     * @param {string} [options.chatCompletionSource] Chat completion source
     * @param {boolean} [options.returnInvalidJson=false] Whether to return the raw JSON string even if it fails to parse
     * @returns {string} Extracted JSON string from the response data
     */
    function extractJsonFromData(data, { mainApi = null, chatCompletionSource = null, returnInvalidJson = false } = {}) {
        const { chat_completion_sources } = host;
        mainApi = mainApi ?? main_api;
        chatCompletionSource = chatCompletionSource ?? host.getOaiSettings().chat_completion_source;

        const tryParse = (/** @type {string} */ value) => {
            try {
                return JSON.parse(value);
            } catch (e) {
                console.debug('Failed to parse content as JSON.', e);
            }
        };

        let result = {};

        switch (mainApi) {
            case 'openai': {
                const text = extractMessageFromData(data, mainApi);
                switch (chatCompletionSource) {
                    case chat_completion_sources.CLAUDE: {
                        const hasChoices = Array.isArray(data?.choices)
                            && data.choices.length > 0
                            && data.choices[0]?.message
                            && typeof data.choices[0].message === 'object';
                        const choiceToolArgs = hasChoices ? data.choices[0].message.tool_calls?.[0]?.function?.arguments : undefined;
                        const parsedChoiceTool = typeof choiceToolArgs === 'string'
                            ? tryParse(choiceToolArgs)
                            : (choiceToolArgs && typeof choiceToolArgs === 'object' ? choiceToolArgs : undefined);
                        const nativeToolInput = !hasChoices && Array.isArray(data?.content)
                            ? data.content.find(x => x?.type === 'tool_use')?.input
                            : undefined;
                        result = parsedChoiceTool ?? nativeToolInput ?? tryParse(text);
                        if (!result && returnInvalidJson) {
                            return typeof choiceToolArgs === 'string' && choiceToolArgs.length > 0 ? choiceToolArgs : text;
                        }
                        break;
                    }
                    case chat_completion_sources.PERPLEXITY:
                        result = tryParse(host.removeReasoningFromString(text));
                        if (!result && returnInvalidJson) {
                            return text;
                        }
                        break;
                    case chat_completion_sources.VERTEXAI:
                    case chat_completion_sources.MAKERSUITE:
                    case chat_completion_sources.DEEPSEEK:
                    case chat_completion_sources.AI21:
                    case chat_completion_sources.GROQ:
                    case chat_completion_sources.POLLINATIONS:
                    case chat_completion_sources.AIMLAPI:
                    case chat_completion_sources.OPENAI:
                    case chat_completion_sources.OPENROUTER:
                    case chat_completion_sources.MISTRALAI:
                    case chat_completion_sources.CUSTOM:
                    case chat_completion_sources.COHERE:
                    case chat_completion_sources.XAI:
                    case chat_completion_sources.ELECTRONHUB:
                    case chat_completion_sources.CHUTES:
                    case chat_completion_sources.AZURE_OPENAI:
                    case chat_completion_sources.ZAI:
                    default:
                        result = tryParse(text);
                        if (!result && returnInvalidJson) {
                            return text;
                        }
                        break;
                }
            } break;
        }

        return JSON.stringify(result ?? {});
    }

    /**
     * Extracts multiswipe swipes from the response data.
     * @param {Object} data Response data
     * @param {string} type Type of generation
     * @returns {string[]} Array of extra swipes
     */
    function extractMultiSwipes(data, type) {
        const swipes = [];

        if (!data) {
            return swipes;
        }

        if (type === 'continue' || type === 'impersonate' || type === 'quiet') {
            return swipes;
        }

        const mainApi = main_api;
        const textgenSettings = host.getTextgenSettings();
        const { textgen_types } = host;

        if (mainApi === 'textgenerationwebui' && textgenSettings.type === textgen_types.LLAMACPP) {
            if (!Array.isArray(data)) {
                return swipes;
            }

            const multiSwipeCount = data.length - 1;
            if (multiSwipeCount <= 0) {
                return swipes;
            }

            for (let i = 1; i < data.length; i++) {
                const text = data?.[i]?.content ?? '';
                swipes.push(text);
            }
        }

        if (mainApi === 'openai' || (mainApi === 'textgenerationwebui' && [textgen_types.MANCER, textgen_types.VLLM, textgen_types.APHRODITE, textgen_types.TABBY, textgen_types.INFERMATICAI].includes(textgenSettings.type))) {
            if (!Array.isArray(data.choices)) {
                return swipes;
            }

            const multiSwipeCount = data.choices.length - 1;

            if (multiSwipeCount <= 0) {
                return swipes;
            }

            for (let i = 1; i < data.choices.length; i++) {
                const text = data?.choices[i]?.message?.content ?? data?.choices[i]?.text ?? '';
                swipes.push(text);
            }
        }

        const cleanedSwipes = swipes.map(text => cleanUpMessage({
            getMessage: text,
            isImpersonate: false,
            isContinue: false,
            displayIncompleteSentences: false,
        }));

        return cleanedSwipes;
    }

    /**
     * Formats a message according to user settings
     * @param {object} [options] - Additional options.
     * @param {string} [options.getMessage] The message to clean up
     * @param {boolean} [options.isImpersonate] Whether this is an impersonated message
     * @param {boolean} [options.isContinue] Whether this is a continued message
     * @param {boolean} [options.displayIncompleteSentences] Whether to keep incomplete sentences at the end.
     * @param {array} [options.stoppingStrings] Array of stopping strings.
     * @param {boolean} [options.includeUserPromptBias] Whether to permit prepending the user prompt bias at the beginning.
     * @param {boolean} [options.trimNames] Whether to allow trimming "{{char}}:" or "{{user}}:" from the beginning.
     * @param {boolean} [options.trimWrongNames] Whether to allow deleting responses prefixed by the incorrect name, depending on isImpersonate
     *
     * @returns {string} The formatted message
     */
    function cleanUpMessage({ getMessage, isImpersonate, isContinue, displayIncompleteSentences = false, stoppingStrings = null, includeUserPromptBias = true, trimNames = true, trimWrongNames = true } = {}) {
        if (arguments.length > 0 && typeof arguments[0] !== 'object') {
            console.trace('cleanUpMessage called with positional arguments. Please use an object instead.');
            [getMessage, isImpersonate, isContinue, displayIncompleteSentences, stoppingStrings, includeUserPromptBias, trimNames, trimWrongNames] = arguments;
        }

        if (!getMessage) {
            return '';
        }

        const powerUser = host.getPowerUser();
        const mainApi = main_api;

        // Add the prompt bias before anything else
        if (
            includeUserPromptBias &&
            powerUser.user_prompt_bias &&
            !isImpersonate &&
            !isContinue &&
            powerUser.user_prompt_bias.length !== 0
        ) {
            getMessage = host.substituteParams(powerUser.user_prompt_bias) + getMessage;
        }

        // Allow for caching of stopping strings. getStoppingStrings is an expensive function, especially with macros
        // enabled, so for streaming, we call it once and then pass it into each cleanUpMessage call.
        if (!stoppingStrings) {
            stoppingStrings = host.getStoppingStrings(isImpersonate, isContinue, mainApi);
        }

        for (const stoppingString of stoppingStrings) {
            if (stoppingString.length) {
                for (let j = stoppingString.length; j > 0; j--) {
                    if (getMessage.slice(-j) === stoppingString.slice(0, j)) {
                        getMessage = getMessage.slice(0, -j);
                        break;
                    }
                }
            }
        }

        // Regex uses vars, so add before formatting
        getMessage = host.getRegexedString(getMessage, isImpersonate ? host.regex_placement.USER_INPUT : host.regex_placement.AI_OUTPUT);

        if (powerUser.collapse_newlines) {
            getMessage = host.collapseNewlines(getMessage);
        }

        // trailing invisible whitespace before every newlines, on a multiline string
        // "trailing whitespace on newlines       \nevery line of the string    \n?sample text" ->
        // "trailing whitespace on newlines\nevery line of the string\nsample text"
        getMessage = getMessage.replace(/[^\S\r\n]+$/gm, '');

        if (trimWrongNames) {
            // If this is an impersonation, delete the entire response if it starts with "{{char}}:"
            // If this isn't an impersonation, delete the entire response if it starts with "{{user}}:"
            // Also delete any trailing text that starts with the wrong name.
            // This only occurs if the corresponding "power_user.allow_nameX_display" is false.

            let wrongName = isImpersonate
                ? (!powerUser.allow_name2_display ? name2 : '')  // char
                : (!powerUser.allow_name1_display ? name1 : '');  // user

            if (wrongName) {
                // If the message starts with the wrong name, delete the entire response
                let startIndex = getMessage.indexOf(`${wrongName}:`);
                if (startIndex === 0) {
                    getMessage = '';
                    console.debug(`Message started with the wrong name: "${wrongName}" - response was deleted.`);
                }

                // If there is trailing text starting with the wrong name, trim it off.
                startIndex = getMessage.indexOf(`\n${wrongName}:`);
                if (startIndex >= 0) {
                    getMessage = getMessage.substring(0, startIndex);
                }
            }
        }

        if (getMessage.indexOf('<|endoftext|>') != -1) {
            getMessage = getMessage.substring(0, getMessage.indexOf('<|endoftext|>'));
        }
        const isInstruct = powerUser.instruct.enabled && mainApi !== 'openai';
        const isNotEmpty = (str) => str && str.trim() !== '';
        if (isInstruct && powerUser.instruct.stop_sequence) {
            if (getMessage.indexOf(powerUser.instruct.stop_sequence) != -1) {
                getMessage = getMessage.substring(0, getMessage.indexOf(powerUser.instruct.stop_sequence));
            }
        }
        // Only use the first sequence before the user prompt turn marker.
        if (isInstruct && isNotEmpty(powerUser.instruct.input_sequence)) {
            if (getMessage.indexOf(powerUser.instruct.input_sequence) != -1) {
                getMessage = getMessage.substring(0, getMessage.indexOf(powerUser.instruct.input_sequence));
            }
        }

        // Remove instruct sequences leaking to the output
        if (isInstruct && powerUser.instruct.sequences_as_stop_strings) {
            const sequences = [
                { value: powerUser.instruct.input_sequence, apply: isImpersonate && isNotEmpty(powerUser.instruct.input_sequence) },
                { value: powerUser.instruct.output_sequence, apply: !isImpersonate && isNotEmpty(powerUser.instruct.output_sequence) },
                { value: powerUser.instruct.last_output_sequence, apply: !isImpersonate && isNotEmpty(powerUser.instruct.last_output_sequence) },
            ];
            for (const seq of sequences.filter(s => s.apply)) {
                seq.value.split('\n').filter(line => line.trim() !== '').forEach(line => { getMessage = getMessage.replaceAll(line, ''); });
            }
        }

        // clean-up group message from excessive generations
        if (host.getSelectedGroup()) {
            getMessage = host.cleanGroupMessage(getMessage);
        }

        if (!powerUser.allow_name2_display) {
            const name2Escaped = host.escapeRegex(name2);
            getMessage = getMessage.replace(new RegExp(`(^|\n)${name2Escaped}:\\s*`, 'g'), '$1');
        }

        if (isImpersonate) {
            getMessage = getMessage.trim();
        }

        if (powerUser.auto_fix_generated_markdown) {
            getMessage = host.fixMarkdown(getMessage, false);
        }

        if (trimNames) {
            // If this is an impersonation, trim "{{user}}:" from the beginning
            // If this isn't an impersonation, trim "{{char}}:" from the beginning.
            // Only applied when the corresponding "power_user.allow_nameX_display" is false.
            const nameToTrim2 = isImpersonate
                ? (!powerUser.allow_name1_display ? name1 : '')  // user
                : (!powerUser.allow_name2_display ? name2 : '');  // char

            if (nameToTrim2 && getMessage.startsWith(nameToTrim2 + ':')) {
                getMessage = getMessage.replace(nameToTrim2 + ':', '');
                getMessage = getMessage.trimStart();
            }
        }

        if (isImpersonate) {
            getMessage = getMessage.trim();
        }

        if (!displayIncompleteSentences && powerUser.trim_sentences) {
            getMessage = host.trimToEndSentence(getMessage);
        }

        if (powerUser.trim_spaces && !host.PromptReasoning.getLatestPrefix()) {
            getMessage = getMessage.trim();
        }

        return getMessage;
    }

    return {
        getGenerateUrl,
        extractTitleFromData,
        extractImagesFromData,
        parseAndSaveLogprobs,
        extractMessageFromData,
        extractJsonFromData,
        extractMultiSwipes,
        cleanUpMessage,
    };
}
