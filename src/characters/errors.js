/**
 * Base error for character domain failures with an HTTP-compatible status and machine code.
 */
export class CharacterDomainError extends Error {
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
 * Raised when character input arguments fail validation.
 */
export class CharacterValidationError extends CharacterDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('CharacterValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested character card or resource cannot be found.
 */
export class CharacterNotFoundError extends CharacterDomainError {
    /**
     * @param {string} [message='Character not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Character not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('CharacterNotFoundError', message, { code, status: 404, details });
    }
}

/**
 * Raised when a character card file exists but cannot be parsed as a valid resource.
 */
export class CharacterInvalidResourceError extends CharacterDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_resource']
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_resource', details } = options || {};
        super('CharacterInvalidResourceError', message, { code, status: 422, details });
    }
}

/**
 * Raised when a character operation is rejected due to safety or path restrictions.
 */
export class CharacterForbiddenError extends CharacterDomainError {
    /**
     * @param {string} [message='Forbidden.']
     * @param {object} [options]
     * @param {string} [options.code='forbidden']
     * @param {*} [options.details]
     */
    constructor(message = 'Forbidden.', options = {}) {
        const { code = 'forbidden', details } = options || {};
        super('CharacterForbiddenError', message, { code, status: 403, details });
    }
}
