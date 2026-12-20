/**
 * Lightweight zero-dependency invalidation hooks for per-user skill runtime state.
 * Decouples services (trash, characters, presets, users) from Express route setup.
 * @type {((handle: string) => void) | null}
 */
let skillMemoryIndexInvalidator = null;

/**
 * Callback that evicts all per-user cached skill runtime resources (repository,
 * memory index, and fresh-install populate marker) on account deletion, reset,
 * or overwrite restore.
 * @type {((handle: string) => void) | null}
 */
let skillUserResourceEvictor = null;

/**
 * Registers the active skill memory index invalidator callback.
 * @param {((handle: string) => void) | null} invalidator
 * @returns {((handle: string) => void) | null}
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
 * Registers the callback that evicts per-user skill runtime resources.
 * @param {((handle: string) => void) | null} evictor
 * @returns {((handle: string) => void) | null}
 */
export function setSkillUserResourceEvictor(evictor) {
    if (evictor !== null && evictor !== undefined && typeof evictor !== 'function') {
        throw new TypeError('setSkillUserResourceEvictor: evictor must be a function or null');
    }
    const previous = skillUserResourceEvictor;
    skillUserResourceEvictor = evictor ?? null;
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

/**
 * Evicts all per-user skill runtime caches (repository, memory index, and
 * fresh-install populate marker) for a user handle when registered.
 * @param {string} handle User profile handle
 * @returns {void}
 */
export function evictUserSkillResources(handle) {
    if (typeof handle !== 'string' || !handle) {
        return;
    }
    if (typeof skillUserResourceEvictor === 'function') {
        skillUserResourceEvictor(handle);
    }
}
