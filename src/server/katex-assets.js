// SPDX-License-Identifier: AGPL-3.0-or-later

import path from 'node:path';

import express from 'express';

import { serverDirectory } from '../server-directory.js';

/**
 * Mounts read-only KaTeX stylesheet and webfont assets from `node_modules/katex/dist`
 * under `/lib/katex` so both main chat and Workbench can render LaTeX math offline.
 * @param {import('express').Express} app
 */
export function mountKatexAssets(app) {
    app.use('/lib/katex', express.static(
        path.join(serverDirectory, 'node_modules/katex/dist'),
        { maxAge: 0, etag: true },
    ));
}
