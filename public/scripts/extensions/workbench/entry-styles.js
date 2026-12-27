// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Minimal inline stylesheet for Workbench's host-page entry points (topbar
// drawer icon and native character/world/preset toolbar AI buttons). Keeps
// the full workbench/style.css stylesheet unloaded until the Workbench app
// itself is mounted.

const WORKBENCH_ENTRY_CSS_ID = 'luker-workbench-entry-css';

const WORKBENCH_ENTRY_CSS = `
#top-settings-holder .wb-topbar-drawer {
    flex: 0 1 auto;
    width: 100%;
    min-width: 0;
}
#top-settings-holder .wb-topbar-drawer > .drawer-header {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
}
.wb-native-ai-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 0 7px;
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
}
.wb-native-ai-btn i {
    font-size: 12px;
}
`.trim();

export function ensureWorkbenchEntryStyles(doc = globalThis.document) {
    if (!doc?.head) return;
    if (doc.getElementById(WORKBENCH_ENTRY_CSS_ID)) return;
    const style = doc.createElement('style');
    style.id = WORKBENCH_ENTRY_CSS_ID;
    style.textContent = WORKBENCH_ENTRY_CSS;
    doc.head.appendChild(style);
}

export function removeWorkbenchEntryStyles(doc = globalThis.document) {
    if (!doc) return;
    doc.getElementById(WORKBENCH_ENTRY_CSS_ID)?.remove();
}
