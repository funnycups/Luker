// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)

// Preload scripts run as sandboxed CommonJS regardless of the package's
// `"type": "module"`, so this file uses `require`, not ESM imports.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('LukerFirstRun', {
    getState: () => ipcRenderer.invoke('luker:first-run:get-state'),
    chooseDirectory: () => ipcRenderer.invoke('luker:first-run:choose-directory'),
    resetToDefault: () => ipcRenderer.invoke('luker:first-run:reset-default'),
    confirm: (targetPath) => ipcRenderer.invoke('luker:first-run:confirm', { targetPath }),
});
