/**
 * Review popups shown when importing a character card or preset JSON carrying
 * non-default `customTools[]` entries, or when the pre-run gate intercepts an
 * unapproved character card.
 *
 * Custom tools execute JavaScript with full access to the active Luker session,
 * so incoming non-default tools require explicit user confirmation.
 */

const __ctx = Luker.getContext();
const Popup = __ctx.Popup;
const POPUP_TYPE = __ctx.POPUP_TYPE;
const POPUP_RESULT = __ctx.POPUP_RESULT;
import { escapeHtml as esc } from '../../lib/html-escape.js';

const RESULT_AFFIRMATIVE = POPUP_RESULT?.AFFIRMATIVE ?? 1;
const RESULT_NEGATIVE = POPUP_RESULT?.NEGATIVE ?? 0;
const RESULT_WITHOUT = POPUP_RESULT?.CUSTOM1 ?? 1001;

function buildToolsListHtml(tools, t) {
    return tools.map(tool => `
        <li class="luker_orch_ct_import_item">
            <div class="luker_orch_ct_import_head">
                <code class="luker_orch_ct_import_name">${esc(tool?.name || '')}</code>
                <span class="luker_orch_ct_mode">[${esc(tool?.mode === 'read' ? 'read' : 'write')}]</span>
            </div>
            ${tool?.description ? `<div class="luker_orch_ct_import_desc">${esc(tool.description)}</div>` : ''}
            <details class="luker_orch_ct_import_body">
                <summary>${esc(t('View body...'))}</summary>
                <pre class="monospace luker_orch_ct_import_pre">${esc(tool?.body || '')}</pre>
                ${tool?.simulateBody ? `<pre class="monospace luker_orch_ct_import_pre">${esc(tool.simulateBody)}</pre>` : ''}
            </details>
        </li>
    `).join('');
}

function buildReviewWrapperHtml(warningText, tools, t) {
    return `
<div class="luker_orch_ct_import_review">
    <div class="luker_orch_ct_warning">
        ${esc(warningText)}
    </div>
    <ul class="luker_orch_ct_import_list">${buildToolsListHtml(tools, t)}</ul>
</div>
    `;
}

/**
 * Three-way import review popup ('with' | 'without' | 'cancel') for incoming
 * character cards or standalone orchestrator preset JSON files.
 *
 * @param {object} opts
 * @param {Array<object>} opts.tools Non-default customTools entries.
 * @param {(s: string) => string} opts.t i18n helper.
 * @param {'character' | 'preset'} [opts.source='character']
 * @returns {Promise<'with' | 'without' | 'cancel'>}
 */
export async function reviewIncomingCustomTools({ tools, t, source = 'character' }) {
    const arr = Array.isArray(tools) ? tools : [];
    if (arr.length === 0) {
        return 'with';
    }

    const template = source === 'preset'
        ? t('This preset ships ${0} custom tools that will run JavaScript with full access to your Luker session:')
        : t('This character ships ${0} custom tools that will run JavaScript with full access to your Luker session:');
    const html = buildReviewWrapperHtml(template.replace('${0}', String(arr.length)), arr, t);
    const popup = new Popup(html, POPUP_TYPE.TEXT, '', {
        okButton: t('Apply with tools'),
        cancelButton: t('Cancel'),
        wide: true,
        allowVerticalScrolling: true,
        customButtons: [
            { text: t('Apply without tools'), result: RESULT_WITHOUT, appendAtEnd: true },
        ],
    });
    const result = await popup.show();
    if (result === RESULT_AFFIRMATIVE) return 'with';
    if (result === RESULT_WITHOUT) return 'without';
    return 'cancel';
}

/**
 * Two-way pre-run confirmation popup ('allow' | 'skip') for character cards
 * carrying unapproved non-default custom tools at runtime. Never mutates or
 * strips on-disk card data when skipped.
 *
 * @param {object} opts
 * @param {Array<object>} opts.tools Non-default customTools entries.
 * @param {(s: string) => string} opts.t i18n helper.
 * @returns {Promise<'allow' | 'skip'>}
 */
export async function reviewPreRunCardCustomTools({ tools, t }) {
    const arr = Array.isArray(tools) ? tools : [];
    if (arr.length === 0) {
        return 'allow';
    }

    const warning = t('This character card contains ${0} unapproved custom tools that will run JavaScript with full access to your Luker session:')
        .replace('${0}', String(arr.length));
    const html = buildReviewWrapperHtml(warning, arr, t);
    const popup = new Popup(html, POPUP_TYPE.CONFIRM, '', {
        okButton: t('Allow & Run'),
        cancelButton: t('Skip custom tools this run'),
        defaultResult: RESULT_NEGATIVE,
        wide: true,
        allowVerticalScrolling: true,
    });
    const result = await popup.show();
    return result === RESULT_AFFIRMATIVE ? 'allow' : 'skip';
}
