/**
 * Lightweight zero-dependency invalidation hook for per-user skill memory indices.
 * Decouples services (trash, characters, presets) from `src/server-startup.js` and Express.
 * @type {((handle: string) => void) | null}
 */
let skillMemoryIndexInvalidator = null;

/**
 * Registers the active skill memory index invalidator callback.
 * @param {((handle: string) => void) | null} invalidator
 * @returns {void}
 */
export function setSkillMemoryIndexInvalidator(invalidator) {
    if (invalidator !== null && invalidator !== undefined && typeof invalidator !== 'function') {
        throw new TypeError('setSkillMemoryIndexInvalidator: invalidator must be a function or null');
    }
    const previous = skillMemoryIndexInvalidator;
    skillMemoryIndexInvalidator = invalidator ?? null;
    return previous;
}

/**
 * Invalidates the cached skill memory index for a user handle when registered.
 * @param {string} handle User profile handle
 * @returns {void}
 */
export function invalidateSkillMemoryIndex(handle) {
    if (typeof handle !== 'string' || !handle) {
        return;
    }
    if (typeof skillMemoryIndexInvalidator === 'function') {
        skillMemoryIndexInvalidator(handle);
    }
}
