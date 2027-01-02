// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Preload scripts run as sandboxed CommonJS regardless of the package's
// `"type": "module"`, so this file uses `require`, not ESM imports.
const { contextBridge, ipcRenderer } = require('electron');

let contextCallback = null;
let bufferedContext = null;

ipcRenderer.on('luker:js-prompt:context', (_event, context) => {
    if (typeof contextCallback === 'function') {
        contextCallback(context);
    } else {
        bufferedContext = context;
    }
});

contextBridge.exposeInMainWorld('lukerJsPrompt', {
    submit(value) {
        ipcRenderer.send('luker:js-prompt:submit', { value: String(value ?? '') });
    },
    cancel() {
        ipcRenderer.send('luker:js-prompt:cancel');
    },
    onContext(callback) {
        contextCallback = callback;
        if (bufferedContext !== null && typeof callback === 'function') {
            const pending = bufferedContext;
            bufferedContext = null;
            callback(pending);
        }
    },
});
