/**
 * Incremental token budget accumulator for World Info entry activation.
 *
 * Counts each newly activated entry's content individually (O(M) total work,
 * reusing per-entry tokenCache hits across turns) and only triggers an exact
 * full-text verification count when the cumulative estimate plus the worst-case
 * per-boundary drift margin reaches the configured budget.
 */
export class IncrementalBudgetCounter {
    #budget;
    #baseTokens;
    #countTokens;
    #getFramingOverhead;

    #accumulatedText = '';
    /** @type {number|null} */
    #framingOverhead = null;
    #estimatedTokens = 0;
    #chunksSinceExactSync = 0;
    #hasCounted = false;

    /**
     * @param {object} options
     * @param {number} options.budget - Token budget ceiling (`>= budget` overflows).
     * @param {number} options.baseTokens - Tokens already accumulated from prior recursion passes.
     * @param {(text: string) => Promise<number>} options.countTokens - Async tokenizer counter (`getTokenCountAsync`).
     * @param {() => Promise<number>} options.getFramingOverhead - Resolves per-call framing overhead once.
     */
    constructor({ budget, baseTokens, countTokens, getFramingOverhead }) {
        this.#budget = budget;
        this.#baseTokens = baseTokens;
        this.#countTokens = countTokens;
        this.#getFramingOverhead = getFramingOverhead;
    }

    /**
     * Appends an entry chunk (`${entry.content}\n`) and optionally checks budget overflow.
     *
     * @param {string} chunk
     * @param {object} options
     * @param {boolean} options.checkBudget - Whether this entry is subject to the token budget.
     * @param {boolean} [options.trackForLaterBudget=false] - Whether later budgeted entries remain in this loop.
     * @returns {Promise<boolean>} True if `checkBudget` is true and the exact accumulated token count reaches `budget`.
     */
    async addChunk(chunk, { checkBudget, trackForLaterBudget = false }) {
        const wasEmpty = this.#accumulatedText.length === 0;
        this.#accumulatedText += chunk;

        if (!checkBudget && !trackForLaterBudget) {
            return false;
        }

        if (this.#framingOverhead === null) {
            this.#framingOverhead = await this.#getFramingOverhead();
        }

        if (!this.#hasCounted) {
            // If this is the very first chunk, counting `chunk` directly equals counting `#accumulatedText`.
            const exact = await this.#countTokens(wasEmpty ? chunk : this.#accumulatedText);
            this.#estimatedTokens = exact;
            this.#chunksSinceExactSync = 0;
            this.#hasCounted = true;
            return checkBudget && (this.#baseTokens + exact) >= this.#budget;
        }

        const chunkCount = await this.#countTokens(chunk);
        const chunkDelta = Math.max(0, chunkCount - this.#framingOverhead);
        this.#estimatedTokens += chunkDelta;
        this.#chunksSinceExactSync += 1;

        if (!checkBudget) {
            return false;
        }

        // Across k concatenation boundaries, BPE / SentencePiece / char-division tokenizers can drift
        // by at most 2 tokens per chunk boundary; verify exact accumulated text once within that band.
        if (this.#baseTokens + this.#estimatedTokens + (this.#chunksSinceExactSync * 2) < this.#budget) {
            return false;
        }

        const exactTokens = await this.#countTokens(this.#accumulatedText);
        this.#estimatedTokens = exactTokens;
        this.#chunksSinceExactSync = 0;
        return (this.#baseTokens + exactTokens) >= this.#budget;
    }
}
