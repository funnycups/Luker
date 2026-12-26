/**
 * Base error for font library domain failures with an HTTP-compatible status and machine code.
 */
export class FontDomainError extends Error {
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
 * Raised when font upload files, font names, IDs, or remote CSS manifests fail validation.
 */
export class FontValidationError extends FontDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_font']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_font', status = 400, details } = options || {};
        super('FontValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested font entry cannot be found.
 */
export class FontNotFoundError extends FontDomainError {
    /**
     * @param {string} [message='Font not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Font not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('FontNotFoundError', message, { code, status: 404, details });
    }
}

/**
 * Raised when fetching a remote font URL fails (network, upstream status, SSRF block, or size cap).
 */
export class FontImportError extends FontDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='import_failed']
     * @param {number} [options.status=502]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'import_failed', status = 502, details } = options || {};
        super('FontImportError', message, { code, status, details });
    }
}
