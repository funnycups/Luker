// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Pure prompt-draft builders for diagnosing orchestration runs and aggregate
// stats in Workbench AI Assistant. Kept separate from `app.js` so the dock
// entry point stays synchronous without eagerly pulling the full workspace UI.

import { i18nFormat, agentName, modeInfo, statusLabel } from '../i18n.js';
import { formatDuration } from './run.js';

export function buildDiagnoseDraft({ runKey, step = 0, runView = null } = {}) {
    if (!runView) {
        return runKey ? i18nFormat('Diagnose orchestration run ${0} and fix any issues found.', runKey) : '';
    }
    const seg = step > 0 ? runView.segments?.[step - 1] : null;
    if (seg) {
        return i18nFormat(
            'Diagnose step ${0} (${1}, ${2}) in orchestration run ${3} (${4} · ${5}). Inspect /settings/extensions/orchestrator.json and /runtime/requests/index.jsonl and fix any prompt or routing issue.',
            step,
            agentName(seg.agentId),
            statusLabel(seg.status),
            runKey || runView.runId,
            modeInfo(runView.mode).label,
            formatDuration(runView.duration),
        );
    }
    return i18nFormat(
        'Diagnose orchestration run ${0} (${1} · ${2} · ${3}${4}). Inspect /settings/extensions/orchestrator.json and /runtime/requests/index.jsonl and fix what caused the problem.',
        runKey || runView.runId,
        modeInfo(runView.mode).label,
        statusLabel(runView.status),
        formatDuration(runView.duration),
        runView.error ? ` · ${runView.error}` : '',
    );
}

export function buildStatsDiagnoseDraft({ stats, mode, focus = '' } = {}) {
    if (!stats) return '';
    if (focus) {
        const agent = stats.agents?.find(a => a.agentId === focus);
        return i18nFormat(
            'Diagnose why "${0}" (${1}) is slow or failing across the recent ${2} "${3}" runs (avg ${4}, ${5} errors). Inspect /settings/extensions/orchestrator.json and /runtime/requests/index.jsonl and optimize its settings.',
            agentName(focus),
            focus,
            stats.runs,
            modeInfo(mode).label,
            formatDuration(agent?.avg || 0),
            agent?.failed || 0,
        );
    }
    return i18nFormat(
        'Diagnose the slowest and most error-prone agents across the recent ${0} "${1}" runs (avg ${2}, ${3} failed runs). Inspect /settings/extensions/orchestrator.json and /runtime/requests/index.jsonl and optimize the bottlenecks.',
        stats.runs,
        modeInfo(mode).label,
        formatDuration(stats.avgDuration),
        stats.failedRuns,
    );
}
