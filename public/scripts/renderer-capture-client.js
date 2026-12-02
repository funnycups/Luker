// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Client for the backend diagnostics endpoints (status, Node memory stats,
// Node heap snapshots, and capture artifact downloads).
import { getRequestHeaders } from '../script.js';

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
 * @returns {Promise<{nodeHeapAvailable?: boolean}>}
 */
export async function readCaptureStatus() {
    return await readEnvelope(await fetch(STATUS_URL, { headers: getRequestHeaders({ omitContentType: true }) }));
}

/**
 * @returns {Promise<object>}
 */
export async function readNodeMemoryStats() {
    return await readEnvelope(await fetch(MEMORY_URL, { headers: getRequestHeaders({ omitContentType: true }) }));
}

/**
 * @returns {Promise<{name: string, bytes: number}>}
 */
export async function requestNodeHeapSnapshot() {
    return await readEnvelope(await fetch(NODE_HEAP_URL, { method: 'POST', headers: getRequestHeaders() }));
}

/**
 * Hand an artifact to the browser's download machinery. The endpoint answers
 * with `Content-Disposition: attachment`, so a plain same-origin navigation is
 * enough. Going through a blob would buffer the whole snapshot in the page's
 * heap, which is the opposite of what the server side does with the bytes.
 * @param {string} name
 */
export function downloadArtifact(name) {
    const anchor = document.createElement('a');
    anchor.href = ARTIFACT_URL + encodeURIComponent(name);
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
}
