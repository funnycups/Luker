import express from 'express';
import {
    getTaskByRequestId,
    cancelDeliveryTaskForRequest,
    abortDeliveryTaskForInspector,
    recordPreAbortTombstone,
    waitForTaskSettle,
} from '../ws-delivery/task-store.js';
import { getActivePersistedTasks } from '../luker-dispatch/chat-persistence.js';
import { abortInspectionByJobId } from '../request-inspector.js';
import { TRANSIENT_SESSION_HEADER } from '../transient-sessions.js';
import { withDispatchLogging } from '../luker-dispatch/logging.js';

/**
 * Router for out-of-band control over in-flight generation jobs. Mounted
 * at `/api/generation` behind the full auth stack.
 *
 *   - `POST /:request_id/abort`  cancel an in-flight generation. Called by
 *                                the ws-delivery fetch proxy when the caller
 *                                aborts an `AbortSignal`.
 *   - `GET  /active`             list jobs still generating for the current
 *                                chat (`avatar_url` + `file_name` in query
 *                                params). Called on page load to reattach
 *                                to any job that survived a reload.
 */
export const generationControlRouter = express.Router();

generationControlRouter.post('/:request_id/abort', async (req, res) => {
    const requestId = String(req.params.request_id || '');
    if (!requestId) {
        return res.status(400).json({ error: 'missing_request_id' });
    }
    const ownerHandle = req.user?.profile?.handle || '';
    const transientSessionId = req.headers[TRANSIENT_SESSION_HEADER.toLowerCase()];
    const source = String(req.body?.source || req.query?.source || '');
    const isPreAbort = source !== 'inspector' && (
        String(req.headers['x-luker-pre-abort'] || '') === '1'
        || req.body?.pre_abort === true
    );

    let job;
    try {
        job = getTaskByRequestId(requestId, ownerHandle, transientSessionId);
    } catch (err) {
        return res.status(403).json({ error: 'forbidden' });
    }
    if (!job) {
        if (isPreAbort) {
            try {
                recordPreAbortTombstone(requestId, ownerHandle, transientSessionId, 'aborted by client');
                return res.status(202).json({ aborted: true, pending: true });
            } catch {
                return res.status(403).json({ error: 'forbidden' });
            }
        }
        return res.status(404).json({ error: 'not_found' });
    }

    if (source === 'inspector') {
        if (!['running', 'queued'].includes(String(job.status || ''))) {
            return res.status(409).json({ aborted: false, error: 'not_running' });
        }
        // Mark the inspector entry first so the dispatch's own
        // `inspection.fail(AbortError)` cannot overwrite the aborted state.
        abortInspectionByJobId(ownerHandle, requestId, 'Aborted from request inspector');
        const aborted = withDispatchLogging(Boolean(job.transientSessionId), () => abortDeliveryTaskForInspector(job, 'Aborted from request inspector'));
        if (!aborted) {
            return res.status(409).json({ aborted: false, error: 'not_running' });
        }
        return res.json({ aborted: true });
    }

    const expectedAttempt = Number(req.headers['x-luker-generation-attempt'] || 0);
    if (Number.isInteger(expectedAttempt) && expectedAttempt > 0 && expectedAttempt !== Number(job.attempt || 1)) {
        return res.json({ aborted: false });
    }
    if (job.transientSessionId) {
        const aborted = withDispatchLogging(true, () => abortDeliveryTaskForInspector(job, 'Aborted by caller'));
        return res.json({ aborted });
    }
    if (String(job.status || '') === 'awaiting_ack') {
        return res.json({
            ok: true,
            aborted: false,
            alreadyCompleted: true,
            persisted: Boolean(job.persisted),
            status: job.status,
        });
    }
    if (String(job.status || '') === 'persisting') {
        await waitForTaskSettle(job);
        return res.json({
            aborted: false,
            persisted: Boolean(job.persisted),
            status: job.status,
        });
    }
    if (['completed', 'failed', 'cancelled'].includes(String(job.status || ''))) {
        if (isPreAbort) {
            // A recycled retry reusing the same job_id may still be in flight
            // to /generate while the prior attempt is terminal. Record a
            // tombstone so the incoming attempt aborts before starting upstream.
            try {
                recordPreAbortTombstone(requestId, ownerHandle, transientSessionId, 'aborted by client');
                return res.status(202).json({ aborted: true, pending: true });
            } catch {
                return res.status(403).json({ error: 'forbidden' });
            }
        }
        return res.json({ aborted: false });
    }
    const result = await cancelDeliveryTaskForRequest(req, requestId, 'Cancelled by user');
    if (!result.ok) {
        return res.status(result.status).json({ error: result.message });
    }
    if (result.alreadyCompleted) {
        return res.json({
            ok: true,
            aborted: false,
            alreadyCompleted: true,
            persisted: Boolean(result.persisted),
            status: result.job?.status,
        });
    }
    return res.json({ aborted: Boolean(result.cancelled) });
});

generationControlRouter.get('/active', (req, res) => {
    // persist_target shape: `{ avatar_url, file_name }`. Any other query
    // params are ignored by getPersistChatKey. When neither is present the
    // helper returns [] (no chat key = no jobs).
    const persistTarget = (req.query && typeof req.query === 'object') ? req.query : null;
    const jobs = getActivePersistedTasks(req, persistTarget);
    return res.json({ jobs });
});
