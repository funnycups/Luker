/**
 * Base error for World Info domain failures with an HTTP-compatible status and machine code.
 */
export class WorldInfoDomainError extends Error {
    /**
     * @param {string} name
     * @param {string | undefined} message
     * @param {object} [options]
     * @param {string} [options.code]
     * @param {number} [options.status]
     * @param {*} [options.details]
     */
    constructor(name, message, { code, status, details } = {}) {
        super(message == null ? undefined : String(message));
        this.name = name;
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

/**
 * Raised when World Info input arguments or documents fail validation.
 */
export class WorldInfoValidationError extends WorldInfoDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('WorldInfoValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested World Info book cannot be found.
 */
export class WorldInfoNotFoundError extends WorldInfoDomainError {
    /**
     * @param {string} [message='World Info not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'World Info not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('WorldInfoNotFoundError', message, { code, status: 404, details });
    }
}

/**
 * Raised when a World Info mutation conflicts with existing state or preconditions.
 */
export class WorldInfoConflictError extends WorldInfoDomainError {
    /**
     * @param {string} [message='World Info conflict.']
     * @param {object} [options]
     * @param {string} [options.code='conflict']
     * @param {number} [options.status=409]
     * @param {*} [options.details]
     */
    constructor(message = 'World Info conflict.', options = {}) {
        const { code = 'conflict', status = 409, details } = options || {};
        super('WorldInfoConflictError', message, { code, status, details });
    }
}

/**
 * Raised when a World Info book cannot be deleted because it is still referenced.
 */
export class WorldInfoBoundError extends WorldInfoConflictError {
    /**
     * @param {string} [message='World Info is bound and cannot be deleted.']
     * @param {object} [options]
     * @param {string} [options.code='world_in_use']
     * @param {*} [options.details]
     */
    constructor(message = 'World Info is bound and cannot be deleted.', options = {}) {
        const { code = 'world_in_use', details } = options || {};
        super(message, { code, status: 409, details });
        this.name = 'WorldInfoBoundError';
    }
}
