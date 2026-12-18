/**
 * Base error for short-term trash operations.
 */
export class TrashError extends Error {
    /**
     * @param {string} [message='Trash operation failed.']
     * @param {object} [options]
     * @param {string} [options.name='TrashError']
     * @param {string} [options.code='trash_error']
     * @param {number} [options.status=500]
     * @param {*} [options.details]
     */
    constructor(message = 'Trash operation failed.', { name = 'TrashError', code = 'trash_error', status = 500, details } = {}) {
        super(message == null ? 'Trash operation failed.' : String(message));
        this.name = name;
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

/**
 * Raised when a trash token or owner/spec input fails validation (HTTP 400).
 */
export class TrashValidationError extends TrashError {
    /**
     * @param {string} [message='Invalid trash request.']
     * @param {object} [options]
     * @param {string} [options.code='invalid_trash_request']
     * @param {*} [options.details]
     */
    constructor(message = 'Invalid trash request.', options = {}) {
        const { code = 'invalid_trash_request', details } = options || {};
        super(message, {
            name: 'TrashValidationError',
            code,
            status: 400,
            details,
        });
    }
}

/**
 * Raised when a trash entry is missing, expired, or already purging (HTTP 404).
 */
export class TrashNotFoundError extends TrashError {
    /**
     * @param {string} [message='Trash entry not found or expired.']
     * @param {object} [options]
     * @param {string} [options.code='trash_not_found']
     * @param {*} [options.details]
     */
    constructor(message = 'Trash entry not found or expired.', options = {}) {
        const { code = 'trash_not_found', details } = options || {};
        super(message, {
            name: 'TrashNotFoundError',
            code,
            status: 404,
            details,
        });
    }
}

/**
 * Raised when restoring a trash entry collides with a newly recreated target (HTTP 409).
 */
export class TrashConflictError extends TrashError {
    /**
     * @param {string | { message?: string, conflicts?: Array<object>, code?: string, details?: * }} [messageOrOptions='Restore target already exists.']
     * @param {object} [options]
     * @param {Array<object>} [options.conflicts]
     * @param {string} [options.code='restore_collision']
     * @param {*} [options.details]
     */
    constructor(messageOrOptions = 'Restore target already exists.', options = {}) {
        const hasOptsFirst = typeof messageOrOptions === 'object' && messageOrOptions !== null;
        const opts = hasOptsFirst ? messageOrOptions : (options || {});
        const msg = hasOptsFirst
            ? (opts.message || 'Restore target already exists.')
            : String(messageOrOptions || 'Restore target already exists.');
        const conflicts = Array.isArray(opts.conflicts) ? opts.conflicts : [];
        super(msg, {
            name: 'TrashConflictError',
            code: opts.code || 'restore_collision',
            status: 409,
            details: opts.details ?? { conflicts },
        });
        this.conflicts = conflicts;
    }
}
