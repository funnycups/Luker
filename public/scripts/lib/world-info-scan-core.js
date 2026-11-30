/**
 * Pure scanning core for World Info evaluation (buffer caching, regex/key matching,
 * and timed effects indexing). Free of DOM/browser globals so it runs identically
 * in browser and unit tests.
 */

const BUFFER_MATCHER = '\x01';
const BUFFER_JOINER = '\n' + BUFFER_MATCHER;
const VALID_TIMED_EFFECT_TYPES = new Set(['sticky', 'cooldown', 'delay']);

/**
 * Escapes RegExp metacharacters in a literal string.
 * @param {string} string
 * @returns {string}
 */
function escapeRegexLiteral(string) {
    return string.replace(/[/\-\\^$*+?.()|[\]{}]/g, '\\$&');
}

/**
 * Parses a regex string into a `RegExp` object.
 *
 * This function works with `/` as delimiter, and each occurrence of it inside the regex has to be escaped.
 * Flags are optional, but can only be valid flags supported by JavaScript's `RegExp` (`g`, `i`, `m`, `s`, `u`, `y`).
 *
 * @param {string} input - A delimited regex string
 * @returns {RegExp|null} The regex object, or null if not a valid regex
 */
export function parseRegexFromString(input) {
    if (typeof input !== 'string' || input.charCodeAt(0) !== 47) {
        return null;
    }

    // Extracting the regex pattern and flags
    const match = input.match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
    if (!match) {
        return null; // Not a valid regex format
    }

    let [, pattern, flags] = match;

    // If we find any unescaped slash delimiter, we also exit out.
    if (pattern.match(/(^|[^\\])\//)) {
        return null;
    }

    // Now we need to actually unescape the slash delimiters, because JS doesn't care about delimiters
    pattern = pattern.replace('\\/', '/');

    // Then we return the regex. If it fails, it was invalid syntax.
    try {
        return new RegExp(pattern, flags);
    } catch {
        return null;
    }
}

/**
 * Core scanning buffer for one evaluation of World Info with scan-scoped caches
 * for assembled haystack slices, lowercase projections, and compiled regexes.
 */
export class WorldInfoBufferCore {
    /**
     * @type {Map<string, object>} Map of entries that need to be activated no matter what
     */
    static externalActivations = new Map();

    #globalScanData = null;
    /** @type {string[]} */
    #depthBuffer = [];
    /** @type {string[]} */
    #recurseBuffer = [];
    /** @type {string[]} */
    #injectBuffer = [];
    #skew = 0;
    #startDepth = 0;

    #maxScanDepth;
    #getGlobalDepth;
    #getCaseSensitive;
    #getMatchWholeWords;
    #scanStateMinActivations;
    #logicAndAny;
    #logicAndAll;

    /** @type {Map<number, string>} */
    #bufferCache = new Map();
    /** @type {Set<string>} */
    #cachedRawSet = new Set();
    /** @type {Map<string, string>} */
    #rawToLowerCache = new Map();
    /** @type {Map<string, RegExp|null>} */
    #regexCache = new Map();
    /** @type {Map<string, RegExp>} */
    #wholeWordRegexCache = new Map();

    /**
     * @param {string[]} messages Array of messages sorted by ascending depth
     * @param {object} globalScanData Chat independent context to be scanned
     * @param {object} config Runtime settings accessors and enum constants
     * @param {number} config.maxScanDepth
     * @param {() => number} config.getGlobalDepth
     * @param {() => boolean} config.getCaseSensitive
     * @param {() => boolean} config.getMatchWholeWords
     * @param {number} config.scanStateMinActivations
     * @param {number} config.logicAndAny
     * @param {number} config.logicAndAll
     */
    constructor(messages, globalScanData, config) {
        this.#maxScanDepth = config.maxScanDepth;
        this.#getGlobalDepth = config.getGlobalDepth;
        this.#getCaseSensitive = config.getCaseSensitive;
        this.#getMatchWholeWords = config.getMatchWholeWords;
        this.#scanStateMinActivations = config.scanStateMinActivations;
        this.#logicAndAny = config.logicAndAny;
        this.#logicAndAll = config.logicAndAll;
        this.#initDepthBuffer(messages);
        this.#globalScanData = globalScanData;
    }

    #initDepthBuffer(messages) {
        for (let depth = 0; depth < this.#maxScanDepth; depth++) {
            if (messages[depth]) {
                this.#depthBuffer[depth] = messages[depth].trim();
            }
            if (depth === messages.length - 1) {
                break;
            }
        }
    }

    #invalidateBufferCache() {
        this.#bufferCache.clear();
        this.#cachedRawSet.clear();
        this.#rawToLowerCache.clear();
    }

    /**
     * Gets a cached regex for a delimited regex needle (or null if not a regex).
     * @param {string} needle
     * @returns {RegExp|null}
     */
    #getCompiledRegex(needle) {
        if (typeof needle !== 'string' || needle.charCodeAt(0) !== 47) {
            return null;
        }
        let compiled = this.#regexCache.get(needle);
        if (compiled === undefined) {
            compiled = parseRegexFromString(needle);
            this.#regexCache.set(needle, compiled);
        }
        return compiled;
    }

    /**
     * Gets a cached whole-word boundary regex for a single-word literal needle.
     * @param {string} transformedNeedle
     * @returns {RegExp}
     */
    #getWholeWordRegex(transformedNeedle) {
        let regex = this.#wholeWordRegexCache.get(transformedNeedle);
        if (regex === undefined) {
            regex = new RegExp(`(?:^|\\W)(${escapeRegexLiteral(transformedNeedle)})(?:$|\\W)`);
            this.#wholeWordRegexCache.set(transformedNeedle, regex);
        }
        return regex;
    }

    /**
     * Gets all messages up to the given depth + global scan fields + injections + recursion buffer.
     * @param {object} entry The entry that triggered the scan
     * @param {number} scanState The state of the scan
     * @returns {string} A slice of buffer until the given depth (inclusive)
     */
    get(entry, scanState) {
        let depth = entry.scanDepth ?? this.getDepth();
        if (depth <= this.#startDepth) {
            return '';
        }

        if (depth < 0) {
            console.error(`[WI] Invalid WI scan depth ${depth}. Must be >= 0`);
            return '';
        }

        if (depth > this.#maxScanDepth) {
            console.warn(`[WI] Invalid WI scan depth ${depth}. Truncating to ${this.#maxScanDepth}`);
            depth = this.#maxScanDepth;
        }

        const effectiveDepth = Math.min(depth, this.#depthBuffer.length);
        const includeRecurse = this.#recurseBuffer.length > 0 && scanState !== this.#scanStateMinActivations;

        let flags = 0;
        if (entry.matchPersonaDescription && this.#globalScanData.personaDescription) flags |= 1;
        if (entry.matchCharacterDescription && this.#globalScanData.characterDescription) flags |= 2;
        if (entry.matchCharacterPersonality && this.#globalScanData.characterPersonality) flags |= 4;
        if (entry.matchCharacterDepthPrompt && this.#globalScanData.characterDepthPrompt) flags |= 8;
        if (entry.matchScenario && this.#globalScanData.scenario) flags |= 16;
        if (entry.matchCreatorNotes && this.#globalScanData.creatorNotes) flags |= 32;
        if (includeRecurse) flags |= 64;

        const cacheKey = (effectiveDepth << 7) | flags;
        const cached = this.#bufferCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }

        let result = BUFFER_MATCHER + this.#depthBuffer.slice(this.#startDepth, effectiveDepth).join(BUFFER_JOINER);

        if (flags & 1) {
            result += BUFFER_JOINER + this.#globalScanData.personaDescription;
        }
        if (flags & 2) {
            result += BUFFER_JOINER + this.#globalScanData.characterDescription;
        }
        if (flags & 4) {
            result += BUFFER_JOINER + this.#globalScanData.characterPersonality;
        }
        if (flags & 8) {
            result += BUFFER_JOINER + this.#globalScanData.characterDepthPrompt;
        }
        if (flags & 16) {
            result += BUFFER_JOINER + this.#globalScanData.scenario;
        }
        if (flags & 32) {
            result += BUFFER_JOINER + this.#globalScanData.creatorNotes;
        }

        if (this.#injectBuffer.length > 0) {
            result += BUFFER_JOINER + this.#injectBuffer.join(BUFFER_JOINER);
        }

        // Min activations should not include the recursion buffer
        if (includeRecurse) {
            result += BUFFER_JOINER + this.#recurseBuffer.join(BUFFER_JOINER);
        }

        this.#bufferCache.set(cacheKey, result);
        this.#cachedRawSet.add(result);
        return result;
    }

    /**
     * Matches the given string against the buffer.
     * @param {string} haystack The string to search in
     * @param {string} needle The string to search for
     * @param {object} entry The entry that triggered the scan
     * @returns {boolean} True if the string was found in the buffer
     */
    matchKeys(haystack, needle, entry) {
        // If the needle is a regex, we do regex pattern matching and override all the other options
        const keyRegex = this.#getCompiledRegex(needle);
        if (keyRegex) {
            keyRegex.lastIndex = 0;
            return keyRegex.test(haystack);
        }

        // Otherwise we do normal matching of plaintext with the chosen entry settings
        const caseSensitive = entry.caseSensitive ?? this.#getCaseSensitive();
        let searchHaystack = haystack;
        let transformedString = needle;
        if (!caseSensitive) {
            let lowerHaystack = this.#rawToLowerCache.get(haystack);
            if (lowerHaystack === undefined) {
                lowerHaystack = haystack.toLowerCase();
                if (this.#cachedRawSet.has(haystack)) {
                    this.#rawToLowerCache.set(haystack, lowerHaystack);
                }
            }
            searchHaystack = lowerHaystack;
            transformedString = needle.toLowerCase();
        }

        const matchWholeWords = entry.matchWholeWords ?? this.#getMatchWholeWords();
        if (matchWholeWords) {
            if (/\s/.test(transformedString)) {
                return searchHaystack.includes(transformedString);
            }
            // Use custom boundaries to include punctuation and other non-alphanumeric characters
            const regex = this.#getWholeWordRegex(transformedString);
            return regex.test(searchHaystack);
        }

        return searchHaystack.includes(transformedString);
    }

    /**
     * Returns match source hints for a key.
     * @param {object} entry WI entry
     * @param {string} needle Key text/regex to match
     * @param {number} scanState The current scan state
     * @returns {Array<object>} Match source hints
     */
    getMatchSourceHints(entry, needle, scanState) {
        const hints = [];
        const key = String(needle || '').trim();
        if (!key) {
            return hints;
        }

        let depth = entry.scanDepth ?? this.getDepth();
        if (!Number.isFinite(depth)) {
            depth = this.getDepth();
        }
        depth = Math.max(0, Math.min(this.#maxScanDepth, Math.floor(depth)));

        for (let index = this.#startDepth; index < depth; index++) {
            const message = this.#depthBuffer[index];
            if (!message) {
                continue;
            }
            if (this.matchKeys(message, key, entry)) {
                hints.push({
                    source: 'chat_depth',
                    depth: index + 1,
                });
            }
        }

        const globalMatchers = [
            ['personaDescription', entry.matchPersonaDescription, this.#globalScanData.personaDescription],
            ['characterDescription', entry.matchCharacterDescription, this.#globalScanData.characterDescription],
            ['characterPersonality', entry.matchCharacterPersonality, this.#globalScanData.characterPersonality],
            ['characterDepthPrompt', entry.matchCharacterDepthPrompt, this.#globalScanData.characterDepthPrompt],
            ['scenario', entry.matchScenario, this.#globalScanData.scenario],
            ['creatorNotes', entry.matchCreatorNotes, this.#globalScanData.creatorNotes],
        ];
        for (const [name, enabled, text] of globalMatchers) {
            if (!enabled || !text) {
                continue;
            }
            if (this.matchKeys(text, key, entry)) {
                hints.push({ source: name });
            }
        }

        for (let index = 0; index < this.#injectBuffer.length; index++) {
            const text = this.#injectBuffer[index];
            if (!text) {
                continue;
            }
            if (this.matchKeys(text, key, entry)) {
                hints.push({
                    source: 'extension_inject',
                    index: index + 1,
                });
            }
        }

        if (scanState !== this.#scanStateMinActivations) {
            for (let index = 0; index < this.#recurseBuffer.length; index++) {
                const text = this.#recurseBuffer[index];
                if (!text) {
                    continue;
                }
                if (this.matchKeys(text, key, entry)) {
                    hints.push({
                        source: 'wi_recursion',
                        index: index + 1,
                    });
                }
            }
        }

        if (hints.length === 0) {
            hints.push({ source: 'scan_buffer' });
        }
        return hints;
    }

    /**
     * Adds a message to the recursion buffer.
     * @param {string} message The message to add
     */
    addRecurse(message) {
        this.#recurseBuffer.push(message);
        this.#invalidateBufferCache();
    }

    /**
     * Adds an injection to the buffer.
     * @param {string} message The injection to add
     */
    addInject(message) {
        this.#injectBuffer.push(message);
        this.#invalidateBufferCache();
    }

    /**
     * Checks if the recursion buffer is not empty.
     * @returns {boolean}
     */
    hasRecurse() {
        return this.#recurseBuffer.length > 0;
    }

    /**
     * Increments skew to advance the scan range.
     */
    advanceScan() {
        this.#skew++;
        this.#invalidateBufferCache();
    }

    /**
     * @returns {number} Settings' depth + current skew.
     */
    getDepth() {
        return this.#getGlobalDepth() + this.#skew;
    }

    /**
     * Get the externally activated version of the entry, if there is one.
     * @param {object} entry WI entry to check
     * @returns {object|undefined}
     */
    getExternallyActivated(entry) {
        return WorldInfoBufferCore.externalActivations.get(`${entry.world}.${entry.uid}`);
    }

    /**
     * Clean-up the external effects for entries.
     */
    resetExternalEffects() {
        WorldInfoBufferCore.externalActivations.clear();
    }

    /**
     * Gets the match score for the given entry.
     * @param {object} entry Entry to check
     * @param {number} scanState The state of the scan
     * @returns {number} The number of key activations for the given entry
     */
    getScore(entry, scanState) {
        const bufferState = this.get(entry, scanState);
        let numberOfPrimaryKeys = 0;
        let numberOfSecondaryKeys = 0;
        let primaryScore = 0;
        let secondaryScore = 0;

        // Increment score for every key found in the buffer
        if (Array.isArray(entry.key)) {
            numberOfPrimaryKeys = entry.key.length;
            for (const key of entry.key) {
                if (this.matchKeys(bufferState, key, entry)) {
                    primaryScore++;
                }
            }
        }

        // Increment score for every secondary key found in the buffer
        if (Array.isArray(entry.keysecondary)) {
            numberOfSecondaryKeys = entry.keysecondary.length;
            for (const key of entry.keysecondary) {
                if (this.matchKeys(bufferState, key, entry)) {
                    secondaryScore++;
                }
            }
        }

        // No keys == no score
        if (!numberOfPrimaryKeys) {
            return 0;
        }

        // Only positive logic influences the score
        if (numberOfSecondaryKeys > 0) {
            switch (entry.selectiveLogic) {
                // AND_ANY: Add both scores
                case this.#logicAndAny:
                    return primaryScore + secondaryScore;
                // AND_ALL: Add both scores if all secondary keys are found, otherwise only primary score
                case this.#logicAndAll:
                    return secondaryScore === numberOfSecondaryKeys ? primaryScore + secondaryScore : primaryScore;
            }
        }

        return primaryScore;
    }
}

/**
 * Timed effects manager for World Info with O(1) active effect membership checks
 * and lazy hash-indexed entry lookup.
 */
export class WorldInfoTimedEffectsCore {
    /** @type {string[]} */
    #chat = [];
    /** @type {object[]} */
    #entries = [];
    /** @type {Map<string, object>|null} */
    #entriesByHash = null;
    #isDryRun = false;
    #getChatMetadata;

    #buffer = {
        'sticky': [],
        'cooldown': [],
        'delay': [],
    };

    #bufferHashes = {
        'sticky': new Set(),
        'cooldown': new Set(),
        'delay': new Set(),
    };

    #onEnded = {
        'sticky': (entry) => {
            if (!entry.cooldown) {
                return;
            }

            const key = this.#getEntryKey(entry);
            const effect = this.#getEntryTimedEffect('cooldown', entry, true);
            this.#getChatMetadata().timedWorldInfo.cooldown[key] = effect;
            console.log(`[WI] Adding cooldown entry ${key} on ended sticky: start=${effect.start}, end=${effect.end}, protected=${effect.protected}`);
            // Set the cooldown immediately for this evaluation
            this.#pushToBuffer('cooldown', entry);
        },

        'cooldown': (entry) => {
            console.debug('[WI] Cooldown ended for entry', entry.uid);
        },

        'delay': () => { },
    };

    /**
     * @param {string[]} chat Array of chat messages
     * @param {object[]} entries Array of entries
     * @param {boolean} isDryRun Whether the operation is a dry run
     * @param {() => object} getChatMetadata Accessor for live chat_metadata object
     */
    constructor(chat, entries, isDryRun = false, getChatMetadata) {
        this.#chat = chat;
        this.#entries = entries;
        this.#isDryRun = isDryRun;
        this.#getChatMetadata = getChatMetadata;
        this.#ensureChatMetadata();
    }

    #ensureChatMetadata() {
        const chatMetadata = this.#getChatMetadata();
        if (!chatMetadata.timedWorldInfo) {
            chatMetadata.timedWorldInfo = {};
        }

        for (const type of ['sticky', 'cooldown']) {
            if (!chatMetadata.timedWorldInfo[type] || typeof chatMetadata.timedWorldInfo[type] !== 'object') {
                chatMetadata.timedWorldInfo[type] = {};
            }

            for (const [key, value] of Object.entries(chatMetadata.timedWorldInfo[type])) {
                if (!value || typeof value !== 'object') {
                    delete chatMetadata.timedWorldInfo[type][key];
                }
            }
        }
    }

    #getEntryHash(entry) {
        return entry.hash;
    }

    #getEntryKey(entry) {
        return `${entry.world}.${entry.uid}`;
    }

    #getEntryByHash(hash) {
        if (!this.#entriesByHash) {
            this.#entriesByHash = new Map();
            for (const entry of this.#entries) {
                const hashKey = String(this.#getEntryHash(entry));
                if (!this.#entriesByHash.has(hashKey)) {
                    this.#entriesByHash.set(hashKey, entry);
                }
            }
        }
        return this.#entriesByHash.get(String(hash));
    }

    #pushToBuffer(type, entry) {
        this.#buffer[type].push(entry);
        this.#bufferHashes[type].add(this.#getEntryHash(entry));
    }

    #getEntryTimedEffect(type, entry, isProtected) {
        return {
            hash: this.#getEntryHash(entry),
            start: this.#chat.length,
            end: this.#chat.length + Number(entry[type]),
            protected: !!isProtected,
        };
    }

    #checkTimedEffectOfType(type, onEnded) {
        const chatMetadata = this.#getChatMetadata();
        const effects = Object.entries(chatMetadata.timedWorldInfo[type]);
        for (const [key, value] of effects) {
            console.log(`[WI] Processing ${type} entry ${key}`, value);
            const entry = this.#getEntryByHash(value.hash);

            if (this.#chat.length <= Number(value.start) && !value.protected) {
                console.log(`[WI] Removing ${type} entry ${key} from timedWorldInfo: chat not advanced`, value);
                delete chatMetadata.timedWorldInfo[type][key];
                continue;
            }

            // Missing entries (they could be from another character's lorebook)
            if (!entry) {
                if (this.#chat.length >= Number(value.end)) {
                    console.log(`[WI] Removing ${type} entry from timedWorldInfo: entry not found and interval passed`, entry);
                    delete chatMetadata.timedWorldInfo[type][key];
                }
                continue;
            }

            // Ignore invalid entries (not configured for timed effects)
            if (!entry[type]) {
                console.log(`[WI] Removing ${type} entry from timedWorldInfo: entry not ${type}`, entry);
                delete chatMetadata.timedWorldInfo[type][key];
                continue;
            }

            if (this.#chat.length >= Number(value.end)) {
                console.log(`[WI] Removing ${type} entry from timedWorldInfo: ${type} interval passed`, entry);
                delete chatMetadata.timedWorldInfo[type][key];
                if (typeof onEnded === 'function') {
                    onEnded(entry);
                }
                continue;
            }

            this.#pushToBuffer(type, entry);
            console.log(`[WI] Timed effect "${type}" applied to entry`, entry);
        }
    }

    #checkDelayEffect() {
        for (const entry of this.#entries) {
            if (!entry.delay) {
                continue;
            }

            if (this.#chat.length < entry.delay) {
                this.#pushToBuffer('delay', entry);
                console.log('[WI] Timed effect "delay" applied to entry', entry);
            }
        }
    }

    checkTimedEffects() {
        if (!this.#isDryRun) {
            this.#checkTimedEffectOfType('sticky', this.#onEnded.sticky);
            this.#checkTimedEffectOfType('cooldown', this.#onEnded.cooldown);
        }
        this.#checkDelayEffect();
    }

    getEffectMetadata(type, entry) {
        if (!this.isValidEffectType(type)) {
            return null;
        }

        const key = this.#getEntryKey(entry);
        return this.#getChatMetadata().timedWorldInfo[type][key];
    }

    #setTimedEffectOfType(type, entry) {
        if (!entry[type]) {
            return;
        }

        const chatMetadata = this.#getChatMetadata();
        const key = this.#getEntryKey(entry);

        if (!chatMetadata.timedWorldInfo[type][key]) {
            const effect = this.#getEntryTimedEffect(type, entry, false);
            chatMetadata.timedWorldInfo[type][key] = effect;

            console.log(`[WI] Adding ${type} entry ${key}: start=${effect.start}, end=${effect.end}, protected=${effect.protected}`);
        }
    }

    setTimedEffects(activatedEntries) {
        if (this.#isDryRun) return;
        for (const entry of activatedEntries) {
            this.#setTimedEffectOfType('sticky', entry);
            this.#setTimedEffectOfType('cooldown', entry);
        }
    }

    setTimedEffect(type, entry, newState) {
        if (!this.isValidEffectType(type)) {
            return;
        }
        if (this.#isDryRun && type !== 'delay') {
            return;
        }

        const chatMetadata = this.#getChatMetadata();
        const key = this.#getEntryKey(entry);
        delete chatMetadata.timedWorldInfo[type][key];

        if (newState) {
            const effect = this.#getEntryTimedEffect(type, entry, false);
            chatMetadata.timedWorldInfo[type][key] = effect;
            console.log(`[WI] Adding ${type} entry ${key}: start=${effect.start}, end=${effect.end}, protected=${effect.protected}`);
        }
    }

    isValidEffectType(type) {
        return typeof type === 'string' && VALID_TIMED_EFFECT_TYPES.has(type.trim().toLowerCase());
    }

    isEffectActive(type, entry) {
        const hashSet = this.#bufferHashes[type];
        if (!hashSet || hashSet.size === 0) {
            return false;
        }
        return hashSet.has(this.#getEntryHash(entry));
    }

    cleanUp() {
        for (const buffer of Object.values(this.#buffer)) {
            buffer.splice(0, buffer.length);
        }
        for (const hashSet of Object.values(this.#bufferHashes)) {
            hashSet.clear();
        }
    }
}
