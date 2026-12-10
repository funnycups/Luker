/**
 * On-demand Node.js backend diagnostics and capture artifact download endpoints.
 *
 * Admin-only: a heap snapshot exposes process memory state, so a secondary
 * account must not be able to trigger or download one.
 */
import { rmSync, statSync } from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
    captureDir,
    captureNodeHeapSnapshot,
    readNodeMemoryStats,
} from '../node-heap-snapshot.js';

/**
 * @param {{ isAdmin: (request: import('express').Request) => boolean }} options
 */
export function createRendererCaptureRouter({ isAdmin }) {
    if (typeof isAdmin !== 'function') {
        throw new Error('renderer-capture: an isAdmin predicate is required');
    }

    const router = express.Router();

    router.use((request, response, next) => {
        if (!isAdmin(request)) {
            response.status(403).json({ error: 'admin only' });
            return;
        }
        next();
    });

    router.get('/status', (_request, response) => {
        response.json({ nodeHeapAvailable: true });
    });

    router.get('/memory', (_request, response) => {
        response.json(readNodeMemoryStats());
    });

    router.post('/node-heap', async (_request, response) => {
        try {
            response.json(await captureNodeHeapSnapshot());
        } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : 500;
            response.status(status).json({ error: error.message });
        }
    });

    router.get('/artifact/:name', (request, response) => {
        const { name } = request.params;
        const directory = path.resolve(captureDir());
        const file = path.resolve(directory, name);

        // The name has to land directly inside the capture directory. Anything
        // that resolves to a parent, to the directory itself, or to a nested
        // path is not an artifact this route serves.
        if (path.dirname(file) !== directory) {
            response.status(400).json({ error: 'invalid artifact name' });
            return;
        }

        let stat = null;
        try {
            stat = statSync(file);
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
        }

        // A directory is not a capture artifact, and handing one to the
        // downloader would leave the cleanup below removing a directory.
        if (!stat || !stat.isFile()) {
            response.status(404).json({ error: 'artifact not found' });
            return;
        }

        response.download(file, name, (error) => {
            try {
                // Use the absolute path captured during request handling rather
                // than re-reading globalThis.DATA_ROOT asynchronously.
                rmSync(file, { force: true });
            } catch {
                // Best-effort cleanup after download completes or aborts.
            }
            if (error && !response.headersSent) {
                response.status(500).json({ error: error.message });
            }
        });
    });

    return router;
}
