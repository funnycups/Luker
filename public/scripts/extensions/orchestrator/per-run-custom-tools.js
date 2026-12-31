/**
 * Per-run Layer-3 registry — compiles profile.customTools[] entries into
 * { exec, simulate, mode, source, schema } shape that loop-tools.js
 * executeLoopTool can dispatch verbatim.
 *
 * Character-card profiles (`profile.source === 'character'`) are additionally
 * gated against `isCardCustomToolApproved` as a last-line defense so unapproved
 * third-party JavaScript is never compiled even if a runtime is invoked
 * directly without passing through the interactive pre-run review popup.
 *
 * Compile failures (SyntaxError, etc.) skip the offending entry with a
 * console.warn + optional trace event. Other entries continue to work.
 *
 * The trace event helper is injected (rather than imported) so this
 * module stays independent of any per-runner trace implementation. Each
 * runner (loop / spec / agenda / director) builds its own inline trace
 * helpers post-Stage-3 of the run-panel refactor and forwards the local
 * `recordRuntimeEvent` (or equivalent) here.
 */

import { compileCustomToolBody } from './custom-tools-sanitize.js';
import { isCardCustomToolApproved } from './custom-tools-trust.js';

export function buildPerRunCustomToolRegistry(profile, trace, recordEvent = null, opts = null) {
    const out = new Map();
    const entries = Array.isArray(profile?.customTools) ? profile.customTools : [];
    const isCharacterSource = profile?.source === 'character';
    const avatar = isCharacterSource ? String(profile?.key || '').trim() : '';
    const trustSettings = isCharacterSource
        ? (opts?.settings ?? globalThis.Luker?.getContext?.()?.extensionSettings?.orchestrator ?? null)
        : null;

    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        if (isCharacterSource && !isCardCustomToolApproved(trustSettings, avatar, entry)) {
            console.warn(`[orchestrator] custom tool '${entry.name}' from character '${avatar}' skipped: unapproved.`);
            if (trace && typeof recordEvent === 'function') {
                recordEvent(trace, 'custom_tool_unapproved_skipped', {
                    name: String(entry.name || ''),
                    avatar,
                });
            }
            continue;
        }
        try {
            const exec = compileCustomToolBody(entry.body);
            const simulateSource = String(entry.simulateBody || '');
            const simulate = simulateSource
                ? compileCustomToolBody(simulateSource)
                : null;
            out.set(entry.name, {
                exec,
                simulate,
                mode: entry.mode === 'read' ? 'read' : 'write',
                source: 'profile',
                displayName: String(entry.displayName || ''),
                schema: {
                    type: 'function',
                    function: {
                        name: entry.name,
                        description: String(entry.description || ''),
                        parameters: entry.parameters && typeof entry.parameters === 'object'
                            ? entry.parameters
                            : { type: 'object' },
                    },
                },
            });
        } catch (err) {
            console.warn(`[orchestrator] custom tool '${entry.name}' compile failed:`, err);
            if (trace && typeof recordEvent === 'function') {
                recordEvent(trace, 'custom_tool_compile_failed', {
                    name: String(entry.name || ''),
                    error: String(err?.message || err),
                });
            }
        }
    }
    return out;
}
