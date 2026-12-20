/**
 * Base error for theme domain failures with an HTTP-compatible status and machine code.
 */
export class ThemeDomainError extends Error {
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
 * Raised when theme input arguments or documents fail validation.
 */
export class ThemeValidationError extends ThemeDomainError {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {string} [options.code='invalid_args']
     * @param {number} [options.status=400]
     * @param {*} [options.details]
     */
    constructor(message, options = {}) {
        const { code = 'invalid_args', status = 400, details } = options || {};
        super('ThemeValidationError', message, { code, status, details });
    }
}

/**
 * Raised when a requested theme document cannot be found.
 */
export class ThemeNotFoundError extends ThemeDomainError {
    /**
     * @param {string} [message='Theme not found.']
     * @param {object} [options]
     * @param {string} [options.code='not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Theme not found.', options = {}) {
        const { code = 'not_found', details } = options || {};
        super('ThemeNotFoundError', message, { code, status: 404, details });
    }
}

/**
 * Raised when attempting to overwrite, modify, or delete a read-only built-in theme.
 */
export class ThemeReadOnlyError extends ThemeDomainError {
    /**
     * @param {string} [message='Built-in themes are read-only.']
     * @param {object} [options]
     * @param {string} [options.code='builtin_theme_readonly']
     * @param {*} [options.details]
     */
    constructor(message = 'Built-in themes are read-only.', options = {}) {
        const { code = 'builtin_theme_readonly', details } = options || {};
        super('ThemeReadOnlyError', message, { code, status: 403, details });
    }
}

/**
 * Raised when a theme mutation conflicts with an existing user or built-in theme.
 */
export class ThemeConflictError extends ThemeDomainError {
    /**
     * @param {string} [message='Theme conflict.']
     * @param {object} [options]
     * @param {string} [options.code='rename_target_exists']
     * @param {*} [options.details]
     */
    constructor(message = 'Theme conflict.', options = {}) {
        const { code = 'rename_target_exists', details } = options || {};
        super('ThemeConflictError', message, { code, status: 409, details });
    }
}
