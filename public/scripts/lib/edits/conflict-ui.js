/**
 * Edits lib — interactive conflict resolution popup.
 *
 * Consumes the `conflicts` array returned by `applyEdits` and asks the
 * user, per conflict, what to do: apply-mine (overwrite live), keep-theirs
 * (skip this edit), or manual-edit (provide a custom value).
 *
 * Plugin authors that need a different render for a particular op type can
 * provide `renderConflict(entry)` on their custom op handler; conflict-ui
 * calls it instead of the default 3-pane.
 *
 * Returns a Promise<Resolution[]> where each Resolution is one of:
 *   { decision: 'apply-mine', edit }
 *   { decision: 'keep-theirs', edit }
 *   { decision: 'manual', edit, newValue }    // newValue overrides edit.newValue / op-specific field
 */
import { Popup, POPUP_TYPE } from '../../popup.js';
import { t } from '../../i18n.js';
import { escapeHtml } from '../html-escape.js';

function formatPreviewValue(v) {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function isApplyMineDisabled(entry) {
    return entry?.edit?.op === 'cardapp_patch_file' && entry?.reason === 'patch_target_missing';
}

function formatInitialManualValue(entry) {
    if (typeof entry?.current === 'string') return entry.current;
    if (entry?.current !== undefined) return formatPreviewValue(entry.current);
    return '';
}

function shouldKeepManualValueAsString(entry) {
    return entry?.edit?.op === 'cardapp_patch_file'
        || typeof entry?.current === 'string'
        || typeof entry?.edit?.newValue === 'string';
}

function renderDefaultConflict(entry, index) {
    const div = document.createElement('div');
    div.className = 'luker-studio-merge-entry';
    div.dataset.entryIndex = String(index);

    const path = entry.edit.path || t`(root)`;
    const opName = entry.edit.op;
    const proposedValue = entry.edit.newValue
        ?? entry.edit.new_text
        ?? entry.edit.replace
        ?? entry.edit.insert_text
        ?? entry.edit.value
        ?? t`(see op)`;
    const disallowApplyMine = isApplyMineDisabled(entry);
    const applyMineHtml = disallowApplyMine
        ? ''
        : `<label><input type="radio" name="merge-${index}" value="apply-mine"> ${escapeHtml(t`Apply proposed (overwrite live)`)}</label>`;
    div.innerHTML = `
        <div class="luker-studio-merge-head">
            <code class="luker-studio-merge-path">${escapeHtml(path)}</code>
            <span class="luker-studio-merge-op">${escapeHtml(opName)}</span>
            <span class="luker-studio-merge-reason">${escapeHtml(entry.reason)}</span>
        </div>
        <div class="luker-studio-merge-panes">
            <div class="luker-studio-merge-pane">
                <h4>${escapeHtml(t`Baseline (what AI assumed)`)}</h4>
                <pre>${escapeHtml(formatPreviewValue(entry.baseline))}</pre>
            </div>
            <div class="luker-studio-merge-pane">
                <h4>${escapeHtml(t`Proposed`)}</h4>
                <pre>${escapeHtml(formatPreviewValue(proposedValue))}</pre>
            </div>
            <div class="luker-studio-merge-pane">
                <h4>${escapeHtml(t`Current live`)}</h4>
                <pre>${escapeHtml(formatPreviewValue(entry.current))}</pre>
            </div>
        </div>
        <div class="luker-studio-merge-choices">
            ${applyMineHtml}
            <label><input type="radio" name="merge-${index}" value="keep-theirs" checked> ${escapeHtml(t`Keep live (skip this edit)`)}</label>
            <label><input type="radio" name="merge-${index}" value="manual"> ${escapeHtml(t`Manual edit`)}</label>
            <textarea class="luker-studio-merge-manual" rows="3" placeholder="${escapeHtml(t`Manual value (used only if Manual edit is selected)`)}"></textarea>
        </div>
    `;
    const ta = div.querySelector('.luker-studio-merge-manual');
    if (ta) {
        ta.value = formatInitialManualValue(entry);
    }
    return div;
}

/**
 * Show the conflict resolution popup.
 *
 * @param {ConflictEntry[]} conflicts  from applyEdits
 * @param {object} [opts]
 * @param {(name: string) => OpHandler | null} [opts.getRegisteredOp]  to look up custom renderConflict
 * @returns {Promise<Resolution[] | null>}  null if user cancelled
 */
export async function showConflictResolution(conflicts, opts = {}) {
    if (!Array.isArray(conflicts) || conflicts.length === 0) {
        return [];
    }

    const container = document.createElement('div');
    container.className = 'luker-studio luker-studio-merge';

    const header = document.createElement('div');
    header.className = 'luker-studio-merge-header';
    const headingText = conflicts.length === 1
        ? t`Resolve 1 conflict`
        : t`Resolve ${conflicts.length} conflicts`;
    header.innerHTML = `<h3>${escapeHtml(headingText)}</h3>`;
    container.appendChild(header);

    conflicts.forEach((entry, idx) => {
        let entryNode;
        const customHandler = opts.getRegisteredOp && opts.getRegisteredOp(entry.edit.op);
        if (customHandler && typeof customHandler.renderConflict === 'function') {
            // Custom render returns an element; we wrap it with choice radios.
            const customBody = customHandler.renderConflict(entry);
            entryNode = document.createElement('div');
            entryNode.className = 'luker-studio-merge-entry luker-studio-merge-entry-custom';
            entryNode.dataset.entryIndex = String(idx);
            entryNode.appendChild(customBody);
            const choices = document.createElement('div');
            choices.className = 'luker-studio-merge-choices';
            const applyMineHtml = isApplyMineDisabled(entry)
                ? ''
                : `<label><input type="radio" name="merge-${idx}" value="apply-mine"> ${escapeHtml(t`Apply proposed`)}</label>`;
            choices.innerHTML = `
                ${applyMineHtml}
                <label><input type="radio" name="merge-${idx}" value="keep-theirs" checked> ${escapeHtml(t`Keep live`)}</label>
            `;
            entryNode.appendChild(choices);
        } else {
            entryNode = renderDefaultConflict(entry, idx);
        }
        container.appendChild(entryNode);
    });

    const popup = new Popup(container, POPUP_TYPE.CONFIRM, '', {
        okButton: t`Resolve & Apply`,
        cancelButton: t`Cancel`,
        wider: true,
        allowVerticalScrolling: true,
    });

    const result = await popup.show();
    if (!result) return null;     // user cancelled

    // Collect decisions from the rendered DOM.
    return conflicts.map((entry, idx) => {
        const chosen = container.querySelector(`input[name="merge-${idx}"]:checked`);
        const decision = chosen ? chosen.value : 'keep-theirs';
        if (decision === 'manual') {
            const ta = container.querySelector(`.luker-studio-merge-entry[data-entry-index="${idx}"] .luker-studio-merge-manual`);
            const raw = ta ? String(ta.value ?? '') : '';
            let parsed = raw;
            if (!shouldKeepManualValueAsString(entry)) {
                try { parsed = JSON.parse(raw); } catch { /* keep as string */ }
            }
            return { decision, edit: entry.edit, newValue: parsed };
        }
        return { decision, edit: entry.edit };
    });
}
