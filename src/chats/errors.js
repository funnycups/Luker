const PATCH_CONFLICT_MESSAGES = [
    'JSON Patch test failed',
    'Invalid JSON Patch add path.',
    'Invalid JSON Patch replace path.',
    'Invalid JSON Patch remove path.',
    'Array index out of bounds',
];

const PATCH_VALIDATION_MESSAGES = [
    'JSON Patch operation is missing op.',
    'JSON Patch operation must be an object.',
    'JSON Patch document must be an array.',
    'JSON Patch add operation requires value.',
    'JSON Patch replace operation requires value.',
    'Invalid JSON Patch path.',
    'Invalid JSON Patch path:',
    'Unsafe JSON Patch path segment:',
    'Invalid array index in JSON Patch path:',
    'Unsupported JSON Patch operation:',
];

/**
 * Raised when a chat write fails optimistic concurrency verification.
 */
export class ChatIntegrityConflictError extends Error {
    /**
     * @param {object} [details]
     * @param {string} [details.currentIntegrity]
     * @param {string} [details.expectedIntegrity]
     * @param {string} [details.message]
     */
    constructor({ currentIntegrity = '', expectedIntegrity = '', message } = {}) {
        const normalizedCurrent = typeof currentIntegrity === 'string'
            ? currentIntegrity
            : String(currentIntegrity ?? '');
        const normalizedExpected = typeof expectedIntegrity === 'string'
            ? expectedIntegrity
            : String(expectedIntegrity ?? '');
        super(
            message
                || `Chat integrity conflict. Expected "${normalizedExpected}", current "${normalizedCurrent}".`,
        );
        this.name = 'ChatIntegrityConflictError';
        this.code = 'integrity';
        this.status = 409;
        this.currentIntegrity = normalizedCurrent;
        this.expectedIntegrity = normalizedExpected;
    }
}

/**
 * Raised when an incoming JSON Patch payload is malformed or unsupported.
 */
export class ChatPatchValidationError extends Error {
    /**
     * @param {string} [message]
     */
    constructor(message = 'Invalid chat patch payload.') {
        super(String(message));
        this.name = 'ChatPatchValidationError';
        this.status = 400;
    }
}

/**
 * Raised when a JSON Patch cannot be applied against current document state.
 */
export class ChatPatchConflictError extends Error {
    /**
     * @param {string} [message]
     */
    constructor(message = 'Chat patch conflict.') {
        super(String(message));
        this.name = 'ChatPatchConflictError';
        this.status = 409;
    }
}

/**
 * Raised for domain-level chat validation failures with an HTTP-compatible status.
 */
export class ChatValidationError extends Error {
    /**
     * @param {string} code
     * @param {number} [status=400]
     */
    constructor(code, status = 400) {
        const normalizedCode = String(code || 'validation_error');
        super(normalizedCode);
        this.name = 'ChatValidationError';
        this.code = normalizedCode;
        this.status = status;
    }
}

/**
 * Maps raw JSON Patch errors onto typed chat patch conflict/validation errors.
 * @param {unknown} error
 * @returns {ChatPatchConflictError | ChatPatchValidationError | null}
 */
export function classifyChatPatchError(error) {
    if (error == null) {
        return null;
    }
    if (error instanceof ChatPatchConflictError || error instanceof ChatPatchValidationError) {
        return error;
    }

    const code = typeof error?.code === 'string' ? error.code : '';
    const message = String(error?.message || error || '');

    if (code === 'patch_test_failed' || code === 'patch_missing_parent') {
        return new ChatPatchConflictError(message || 'Chat patch conflict.');
    }
    if (code === 'patch_unsupported_op' || code === 'patch_unsafe_path') {
        return new ChatPatchValidationError(message || 'Invalid chat patch payload.');
    }

    if (!message) {
        return null;
    }

    if (PATCH_CONFLICT_MESSAGES.some(pattern => message.includes(pattern))) {
        return new ChatPatchConflictError(message);
    }

    if (PATCH_VALIDATION_MESSAGES.some(pattern => message.includes(pattern))) {
        return new ChatPatchValidationError(message);
    }

    return null;
}
