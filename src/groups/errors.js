/**
 * Base error for group domain failures with an HTTP-compatible status and machine code.
 */
export class GroupDomainError extends Error {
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
 * Raised when group input arguments or identifiers fail validation.
 */
export class GroupValidationError extends GroupDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('GroupValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested group cannot be found.
 */
export class GroupNotFoundError extends GroupDomainError {
    /**
     * @param {string} [message='Group not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Group not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('GroupNotFoundError', message, { code, status: 404, details });
    }
}
