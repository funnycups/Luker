// public/scripts/extensions/connection-manager/auto-continue-truncated.js
//
// Per-connection-profile setting: when the main-chat model finishes with a
// truncated finish_reason (`length` = hit output-token cap, or
// `content_filter` = safety cutoff mid-reply), automatically dispatch a
// continue. The continue is emitted INSIDE Generate()'s own loop with a
// `continuationChain` flag so downstream extension events fire exactly once
// for the whole chain — the plugin only sees one MESSAGE_RECEIVED /
// CHARACTER_MESSAGE_RENDERED / GENERATION_ENDED for the merged reply.

import { resolveProfile } from './max-retries.js';
import { clampAutoContinueMaxAttempts } from './profile-normalization.js';

export { clampAutoContinueMaxAttempts };

/**
 * Resolve the "auto-continue on truncated" behavior for a connection profile.
 *
 * Lookup priority mirrors max-retries.js:
 *   1. `profileName` if provided (exact match on `name`).
 *   2. The active profile (`selectedProfile`), overlaid with any unsaved live
 *      Advanced edits for the active main-chat session.
 *
 * Returns { enabled, maxAttempts } — enabled is only true when the flag is
 * set AND the attempts cap is > 0. Missing / unset fields → disabled.
 * @param {string} [profileName]
 * @returns {{ enabled: boolean, maxAttempts: number }}
 */
export function getAutoContinueOnTruncated(profileName = '') {
    const profile = resolveProfile(profileName);
    if (!profile) return { enabled: false, maxAttempts: 0 };

    const flag = profile['auto-continue-on-truncated'];
    const enabledFlag = flag === true || flag === 'true';
    const maxAttempts = clampAutoContinueMaxAttempts(profile['auto-continue-on-truncated-max-attempts']);
    return { enabled: enabledFlag && maxAttempts > 0, maxAttempts };
}

/**
 * Finish-reason values that indicate the response was cut off and a continue
 * could sensibly resume:
 *
 *   - length: hit the output-token cap (canonical case)
 *   - content_filter: safety cutoff. Claude `refusal` and Gemini
 *     SAFETY/RECITATION/PROHIBITED_CONTENT/BLOCKLIST/SPII all normalize to
 *     this in protocol-parser's `normalizeFinishReason()`.
 *
 * Explicitly excluded:
 *   - stop / end_turn / stop_sequence: model chose to stop
 *   - tool_calls: model wants to call a tool (handled elsewhere in Generate())
 *   - abort / error: user or system aborted
 *
 * @param {unknown} finishReason
 * @returns {boolean}
 */
export function isTruncatedFinishReason(finishReason) {
    const v = String(finishReason || '');
    return v === 'length' || v === 'content_filter';
}
