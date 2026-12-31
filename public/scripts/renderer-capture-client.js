// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Client for the backend diagnostics endpoints (status, Node memory stats,
// Node heap snapshots, and capture artifact downloads).
import { getRequestHeaders } from '../script.js';
import { createRendererCaptureClient } from './renderer-capture-client-core.js';

const client = createRendererCaptureClient({ getRequestHeaders: (...args) => getRequestHeaders(...args) });

export { createRendererCaptureClient };
export const {
    readCaptureStatus,
    readNodeMemoryStats,
    requestNodeHeapSnapshot,
    downloadArtifact,
} = client;
