/**
 * Base error for settings domain failures with an HTTP-compatible status and machine code.
 */
export class SettingsDomainError extends Error {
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
 * Raised when settings input arguments or snapshot payloads fail validation.
 */
export class SettingsValidationError extends SettingsDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('SettingsValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested settings snapshot or resource cannot be found.
 */
export class SettingsNotFoundError extends SettingsDomainError {
    /**
     * @param {string} [message='Settings snapshot not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Settings snapshot not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('SettingsNotFoundError', message, { code, status: 404, details });
    }
}
