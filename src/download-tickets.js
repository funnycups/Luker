import crypto from 'node:crypto';

// Unclaimed tickets expire so abandoned browser/picker prompts release memory
// without imposing any wall-clock deadline once streaming actually starts.
const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;
// Terminal states stay readable briefly so the client's final status poll
// observes completion, final byte count, or the concrete failure reason.
const DEFAULT_COMPLETED_TTL_MS = 60 * 1000;
const DEFAULT_CLEANUP_INTERVAL_MS = 60 * 1000;
const TICKET_PATTERN = /^[a-f0-9]{64}$/i;

const TERMINAL_STATES = new Set(['done', 'error', 'aborted']);

/**
 * Normalizes and validates a 64-character hex ticket string.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeTicket(raw) {
    const value = String(raw ?? '').trim().toLowerCase();
    return TICKET_PATTERN.test(value) ? value : '';
}

/**
 * Creates an in-process single-use download ticket store.
 *
 * Tickets bridge authenticated POST requests (JSON payload + CSRF protection)
 * to plain same-origin GET navigation downloads so browsers and native
 * WebViews stream response bodies directly to disk instead of buffering them
 * in page memory.
 *
 * @template T
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.pendingTtlMs]
 * @param {number} [options.completedTtlMs]
 * @param {number} [options.cleanupIntervalMs]
 */
export function createDownloadTicketStore({
    now = () => Date.now(),
    pendingTtlMs = DEFAULT_PENDING_TTL_MS,
    completedTtlMs = DEFAULT_COMPLETED_TTL_MS,
    cleanupIntervalMs = DEFAULT_CLEANUP_INTERVAL_MS,
} = {}) {
    /**
     * @type {Map<string, {
     *   ticket: string,
     *   ownerHandle: string,
     *   fileName: string,
     *   payload: T,
     *   status: 'pending' | 'streaming' | 'done' | 'error' | 'aborted',
     *   bytesWritten: number,
     *   error: string | null,
     *   createdAt: number,
     *   updatedAt: number,
     *   completedAt: number | null,
     *   abortHandler: (() => void) | null,
     * }>}
     */
    const entries = new Map();

    function sweep() {
        const currentTime = now();
        for (const [key, entry] of entries) {
            if (entry.status === 'pending' && currentTime - entry.createdAt > pendingTtlMs) {
                entries.delete(key);
            } else if (TERMINAL_STATES.has(entry.status) && entry.completedAt !== null && currentTime - entry.completedAt > completedTtlMs) {
                entries.delete(key);
            }
            // Active `'streaming'` entries are intentionally never expired by wall clock.
        }
    }

    const timer = cleanupIntervalMs > 0
        ? setInterval(sweep, cleanupIntervalMs)
        : null;
    timer?.unref?.();

    /**
     * @param {{ ownerHandle: string, fileName: string, payload: T }} params
     */
    function create({ ownerHandle, fileName, payload }) {
        const normalizedOwner = String(ownerHandle ?? '').trim();
        if (!normalizedOwner) {
            throw new Error('Download ticket requires a non-empty ownerHandle.');
        }
        const ticket = crypto.randomBytes(32).toString('hex');
        const createdAt = now();
        const normalizedFileName = String(fileName || '').trim();
        entries.set(ticket, {
            ticket,
            ownerHandle: normalizedOwner,
            fileName: normalizedFileName,
            payload,
            status: 'pending',
            bytesWritten: 0,
            error: null,
            createdAt,
            updatedAt: createdAt,
            completedAt: null,
            abortHandler: null,
        });
        return {
            ticket,
            fileName: normalizedFileName,
            expiresAt: createdAt + pendingTtlMs,
        };
    }

    /**
     * Verifies owner and non-expired `'pending'` state without consuming the ticket.
     * @param {string} rawTicket
     * @param {string} ownerHandle
     */
    function peek(rawTicket, ownerHandle) {
        const statusLookup = getStatus(rawTicket, ownerHandle);
        if (!statusLookup.ok) {
            return statusLookup;
        }
        if (statusLookup.status.status !== 'pending') {
            return { ok: false, status: 410, error: 'Download ticket has already been used.' };
        }
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry) {
            return { ok: false, status: 404, error: 'Download ticket not found.' };
        }
        return { ok: true, entry };
    }

    /**
     * Atomically verifies owner + pending state and marks the ticket streaming.
     * @param {string} rawTicket
     * @param {string} ownerHandle
     */
    function claim(rawTicket, ownerHandle) {
        const peeked = peek(rawTicket, ownerHandle);
        if (!peeked.ok) {
            return peeked;
        }
        peeked.entry.status = 'streaming';
        peeked.entry.updatedAt = now();
        return peeked;
    }

    /**
     * Returns the client-facing status snapshot for a ticket owned by `ownerHandle`.
     * @param {string} rawTicket
     * @param {string} ownerHandle
     */
    function getStatus(rawTicket, ownerHandle) {
        const ticket = normalizeTicket(rawTicket);
        if (!ticket) {
            return { ok: false, status: 404, error: 'Download ticket not found.' };
        }
        const entry = entries.get(ticket);
        if (!entry) {
            return { ok: false, status: 404, error: 'Download ticket not found.' };
        }
        const callerHandle = String(ownerHandle ?? '').trim();
        if (!callerHandle || entry.ownerHandle !== callerHandle) {
            return { ok: false, status: 403, error: 'Unauthorized' };
        }
        if (entry.status === 'pending' && now() - entry.createdAt > pendingTtlMs) {
            entries.delete(ticket);
            return { ok: false, status: 410, error: 'Download ticket has expired.' };
        }
        return {
            ok: true,
            status: {
                status: entry.status,
                bytesWritten: entry.bytesWritten,
                fileName: entry.fileName,
                error: entry.error,
            },
        };
    }

    /**
     * @param {string} rawTicket
     * @param {number} bytesWritten
     */
    function updateProgress(rawTicket, bytesWritten) {
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry || entry.status !== 'streaming') {
            return;
        }
        const safeBytes = Number.isFinite(bytesWritten) && bytesWritten >= 0 ? Math.floor(bytesWritten) : entry.bytesWritten;
        entry.bytesWritten = Math.max(entry.bytesWritten, safeBytes);
        entry.updatedAt = now();
    }

    /**
     * Registers a server-side abort callback for a claimed streaming ticket.
     * If the ticket was already cancelled before registration completed, invokes
     * `handler` immediately and returns `false`.
     * @param {string} rawTicket
     * @param {(() => void) | null} handler
     * @returns {boolean}
     */
    function setAbortHandler(rawTicket, handler) {
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry) {
            return false;
        }
        if (entry.status === 'aborted') {
            if (typeof handler === 'function') {
                handler();
            }
            return false;
        }
        if (TERMINAL_STATES.has(entry.status)) {
            return false;
        }
        entry.abortHandler = typeof handler === 'function' ? handler : null;
        return true;
    }

    /**
     * Cancels a pending or actively streaming ticket owned by `ownerHandle` and
     * invokes any registered server-side stream abort callback.
     * @param {string} rawTicket
     * @param {string} ownerHandle
     */
    function cancel(rawTicket, ownerHandle) {
        const lookup = getStatus(rawTicket, ownerHandle);
        if (!lookup.ok) {
            return lookup;
        }
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry) {
            return { ok: false, status: 404, error: 'Download ticket not found.' };
        }
        if (TERMINAL_STATES.has(entry.status)) {
            return {
                ok: true,
                status: {
                    status: entry.status,
                    bytesWritten: entry.bytesWritten,
                    fileName: entry.fileName,
                    error: entry.error,
                },
            };
        }
        const abortHandler = entry.abortHandler;
        entry.abortHandler = null;
        const completedAt = now();
        entry.status = 'aborted';
        entry.updatedAt = completedAt;
        entry.completedAt = completedAt;
        if (typeof abortHandler === 'function') {
            abortHandler();
        }
        return {
            ok: true,
            status: {
                status: entry.status,
                bytesWritten: entry.bytesWritten,
                fileName: entry.fileName,
                error: entry.error,
            },
        };
    }

    /**
     * @param {string} rawTicket
     * @param {number} [bytesWritten]
     */
    function markDone(rawTicket, bytesWritten) {
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry || TERMINAL_STATES.has(entry.status)) {
            return;
        }
        if (Number.isFinite(bytesWritten) && bytesWritten >= 0) {
            entry.bytesWritten = Math.max(entry.bytesWritten, Math.floor(bytesWritten));
        }
        const completedAt = now();
        entry.abortHandler = null;
        entry.status = 'done';
        entry.error = null;
        entry.updatedAt = completedAt;
        entry.completedAt = completedAt;
    }

    /**
     * @param {string} rawTicket
     * @param {string} errorMessage
     */
    function markError(rawTicket, errorMessage) {
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry || TERMINAL_STATES.has(entry.status)) {
            return;
        }
        const completedAt = now();
        entry.abortHandler = null;
        entry.status = 'error';
        entry.error = String(errorMessage || 'Download failed.');
        entry.updatedAt = completedAt;
        entry.completedAt = completedAt;
    }

    /**
     * @param {string} rawTicket
     * @param {number} [bytesWritten]
     */
    function markAborted(rawTicket, bytesWritten) {
        const entry = entries.get(normalizeTicket(rawTicket));
        if (!entry || TERMINAL_STATES.has(entry.status)) {
            return;
        }
        if (Number.isFinite(bytesWritten) && bytesWritten >= 0) {
            entry.bytesWritten = Math.max(entry.bytesWritten, Math.floor(bytesWritten));
        }
        const completedAt = now();
        entry.abortHandler = null;
        entry.status = 'aborted';
        entry.updatedAt = completedAt;
        entry.completedAt = completedAt;
    }

    function dispose() {
        if (timer) {
            clearInterval(timer);
        }
        for (const entry of entries.values()) {
            entry.abortHandler = null;
        }
        entries.clear();
    }

    return {
        create,
        peek,
        claim,
        getStatus,
        setAbortHandler,
        cancel,
        updateProgress,
        markDone,
        markError,
        markAborted,
        sweep,
        dispose,
    };
}
