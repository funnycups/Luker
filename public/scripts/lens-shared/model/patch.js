// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Checked settings persistence helper shared by Workbench and plugin settings UIs.

import { i18n } from '../i18n.js';
import { SourceError } from './errors.js';

/** Acknowledge the save batch containing this request, including queued saves. */
export async function saveSettingsChecked(ctx = null) {
    const target = ctx || globalThis.Luker?.getContext?.() || globalThis.lukerContext;
    if (typeof target?.saveSettings !== 'function') {
        throw new SourceError('write-failed', i18n('Failed to save the settings'));
    }
    let saved = false;
    const outcome = await target.saveSettings(0, { onSaved: () => { saved = true; } });
    if (outcome !== undefined) {
        if (!outcome?.ok) throw new SourceError('write-failed', i18n('Failed to save the settings'));
        return;
    }
    if (!saved) throw new SourceError('write-failed', i18n('Failed to save the settings'));
}
