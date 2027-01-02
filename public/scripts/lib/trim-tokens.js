/**
 * Keeps the first or the last tokens of a text.
 * @param {string} text Text with more tokens than the limit
 * @param {object} options
 * @param {number} options.limit Number of tokens to keep
 * @param {number} options.tokenCount Number of tokens in the text
 * @param {string} options.direction 'start' keeps the start of the text, anything else keeps the end
 * @param {(text: string) => number[]} options.encode Splits a text into tokens
 * @param {(tokens: number[]) => { text: string }} options.decode Joins tokens to a text
 * @returns {string} The trimmed text
 */
export function trimToTokenLimit(text, { limit, tokenCount, direction, encode, decode }) {
    const tokens = encode(text);
    if (Array.isArray(tokens) && tokens.length) {
        const trimmed = decode(direction === 'start' ? tokens.slice(0, limit) : tokens.slice(-limit)).text;
        if (trimmed) {
            return trimmed;
        }
    }

    // Tokenizers of remote APIs can count but not decode, and the estimated one has no tokens at all.
    console.warn('The tokenizer cannot split the text, falling back to estimation');
    const characters = Array.from(text);
    const count = Math.floor(characters.length * limit / tokenCount);
    return (direction === 'start' ? characters.slice(0, count) : characters.slice(characters.length - count)).join('');
}
