import { createSettingSearchController } from './lib/setting-search-core.js';
import { getUserSettingsUiController, setCategorySelectInterceptor } from './user-settings-ui.js';

let controller = null;

/**
 * Initializes the cross-category User Settings filtering search controller.
 */
export function initSettingsSearch() {
    if (typeof document === 'undefined') {
        return;
    }
    const root = document.getElementById('user-settings-block');
    const input = document.getElementById('settingsSearch');
    if (!root || !input) {
        return;
    }

    if (controller) {
        controller.destroy();
    }

    controller = createSettingSearchController({
        root,
        input,
        clearButton: document.getElementById('settingsSearchClear'),
        emptyState: document.getElementById('us_search_empty'),
        emptyClearButton: document.getElementById('us_search_empty_clear'),
        uiController: getUserSettingsUiController(),
    });
    controller.init();

    setCategorySelectInterceptor(() => {
        if (controller?.isSearching()) {
            controller.clear({ restoreCategory: false });
        }
    });
}
