// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

const STATUS_URL = '/api/debug/capture/status';
const MEMORY_URL = '/api/debug/capture/memory';
const NODE_HEAP_URL = '/api/debug/capture/node-heap';
const ARTIFACT_URL = '/api/debug/capture/artifact/';

async function readEnvelope(response) {
    const body = await response.json();
    if (!response.ok) {
        throw new Error(body.error || `backend capture request failed: ${response.status}`);
    }
    return body;
}

/**
 * Pure factory for the backend diagnostics endpoints (status, Node memory stats,
 * Node heap snapshots, and capture artifact downloads).
 *
 * @param {{
 *   getRequestHeaders: (options?: { omitContentType?: boolean }) => Record<string, string>,
 *   fetchImpl?: typeof fetch,
 *   documentRef?: Document | null,
 * }} deps
 */
export function createRendererCaptureClient({
    getRequestHeaders,
    fetchImpl = (...args) => globalThis.fetch(...args),
    documentRef = null,
}) {
    /**
     * @returns {Promise<{nodeHeapAvailable?: boolean}>}
     */
    async function readCaptureStatus() {
        return await readEnvelope(await fetchImpl(STATUS_URL, { headers: getRequestHeaders({ omitContentType: true }) }));
    }

    /**
     * @returns {Promise<object>}
     */
    async function readNodeMemoryStats() {
        return await readEnvelope(await fetchImpl(MEMORY_URL, { headers: getRequestHeaders({ omitContentType: true }) }));
    }

    /**
     * @returns {Promise<{name: string, bytes: number}>}
     */
    async function requestNodeHeapSnapshot() {
        return await readEnvelope(await fetchImpl(NODE_HEAP_URL, { method: 'POST', headers: getRequestHeaders() }));
    }

    /**
     * Hand an artifact to the browser's download machinery.
     * @param {string} name
     */
    function downloadArtifact(name) {
        const doc = documentRef || document;
        const anchor = doc.createElement('a');
        anchor.href = ARTIFACT_URL + encodeURIComponent(name);
        anchor.download = name;
        doc.body.appendChild(anchor);
        anchor.click();
        doc.body.removeChild(anchor);
    }

    return {
        readCaptureStatus,
        readNodeMemoryStats,
        requestNodeHeapSnapshot,
        downloadArtifact,
    };
}
