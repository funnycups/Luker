/**
 * Request Inspector — DevTools-like Network panel for generation requests.
 *
 * The heavy inspector UI (`request-inspector-core.js`) is loaded on demand on
 * first open so first paint only registers the toolbar button.
 */

import { callGenericPopup, POPUP_TYPE } from './popup.js';
import { getRequestHeaders } from '../script.js';

let inspectorPromise = null;

function getInspector() {
    if (!inspectorPromise) {
        inspectorPromise = import('./request-inspector-core.js')
            .then(({ createRequestInspector }) => createRequestInspector({
                callGenericPopup,
                POPUP_TYPE,
                getRequestHeaders,
            }))
            .catch((error) => {
                inspectorPromise = null;
                throw error;
            });
    }
    return inspectorPromise;
}

export async function openRequestInspector(requestId = '') {
    const inspector = await getInspector();
    return inspector.openRequestInspector(requestId);
}

jQuery(() => {
    const $btn = $(`
 <div id="request_inspector_button" class="margin0 menu_button_icon menu_button">
 <i class="fa-fw fa-solid fa-satellite-dish"></i>
 <span data-i18n="Inspector">Inspector</span>
 </div>
 `);

    $btn.on('click', () => {
        void openRequestInspector();
    });

    const $logsBtn = $('#server_logs_button');
    if ($logsBtn.length) {
        $logsBtn.after($btn);
    } else {
        $('#account_controls').append($btn);
    }
});
