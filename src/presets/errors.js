/**
 * Base error for preset domain failures with an HTTP-compatible status and machine code.
 */
export class PresetDomainError extends Error {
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
 * Raised when preset input arguments or documents fail validation.
 */
export class PresetValidationError extends PresetDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('PresetValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested preset, extension key, or default template cannot be found.
 */
export class PresetNotFoundError extends PresetDomainError {
    /**
     * @param {string} [message='Preset not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Preset not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('PresetNotFoundError', message, { code, status: 404, details });
    }
}

/**
 * Raised when a preset mutation conflicts with existing state or preconditions.
 */
export class PresetConflictError extends PresetDomainError {
    /**
     * @param {string} [message='Preset conflict.']
     * @param {object} [options]
     * @param {string} [options.code='conflict']
     * @param {number} [options.status=409]
     * @param {*} [options.details]
     */
    constructor(message = 'Preset conflict.', options = {}) {
        const { code = 'conflict', status = 409, details } = options || {};
        super('PresetConflictError', message, { code, status, details });
    }
}
