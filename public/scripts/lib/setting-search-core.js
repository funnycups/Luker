import {
    isElementEnvHidden,
    openEnclosingInlineDrawers,
} from './user-settings-ui-core.js';

/**
 * Tokenizes a search query into lowercase whitespace-delimited AND terms.
 * @param {string} query Raw search string.
 * @returns {string[]} Normalized search tokens.
 */
function tokenizeQuery(query) {
    return String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Builds normalized lowercase searchable text for a `[data-us-item]` element
 * from its text content, `<option>` labels, `data-us-keywords`, and control IDs.
 * @param {Element} item Settings item element.
 * @returns {string} Combined lowercase searchable text.
 */
function getItemSearchableText(item) {
    const parts = [
        item.textContent || '',
        item.getAttribute('data-us-keywords') || '',
        item.id || '',
    ];

    for (const option of item.querySelectorAll('option')) {
        const labelAttr = option.getAttribute('label');
        if (labelAttr) {
            parts.push(labelAttr);
        }
    }

    for (const node of item.querySelectorAll('[id]')) {
        if (node.id) {
            parts.push(node.id);
        }
    }

    return parts.join(' ').replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Resolves the direct `.inline-drawer-content` and header `.inline-drawer-icon`
 * belonging to an `.inline-drawer` container.
 * @param {Element} drawer Inline drawer element.
 * @returns {{ content: HTMLElement | null, icon: Element | null }} Drawer sub-elements.
 */
function findInlineDrawerParts(drawer) {
    const children = Array.from(drawer.children || []);
    const content = children.find((child) => child.classList?.contains('inline-drawer-content')) ?? null;
    const header = children.find((child) => child.classList?.contains('inline-drawer-header')) ?? null;
    const icon = header?.querySelector?.('.inline-drawer-icon') ?? null;
    return { content, icon };
}

/**
 * Captures the pre-search display and icon class state of an `.inline-drawer`.
 * @param {Element} drawer Inline drawer element.
 * @returns {object} Snapshot of drawer content display and icon classes.
 */
function readInlineDrawerState(drawer) {
    const { content, icon } = findInlineDrawerParts(drawer);
    return {
        content,
        icon,
        contentDisplay: content ? content.style.display : '',
        hasUp: icon ? icon.classList.contains('up') : false,
        hasDown: icon ? icon.classList.contains('down') : false,
        hasChevronUp: icon ? icon.classList.contains('fa-circle-chevron-up') : false,
        hasChevronDown: icon ? icon.classList.contains('fa-circle-chevron-down') : false,
    };
}

/**
 * Restores a previously captured `.inline-drawer` display and icon class state.
 * @param {object | undefined} saved Snapshot returned by `readInlineDrawerState`.
 */
function restoreInlineDrawerState(saved) {
    if (!saved) {
        return;
    }
    if (saved.content) {
        saved.content.style.display = saved.contentDisplay;
    }
    if (saved.icon) {
        saved.icon.classList.toggle('up', saved.hasUp);
        saved.icon.classList.toggle('down', saved.hasDown);
        saved.icon.classList.toggle('fa-circle-chevron-up', saved.hasChevronUp);
        saved.icon.classList.toggle('fa-circle-chevron-down', saved.hasChevronDown);
    }
}

/**
 * Checks whether a container holds at least one matched `[data-us-item]`.
 * @param {Element} container Ancestor container element.
 * @param {Set<Element>} matchedItems Matched `[data-us-item]` elements.
 * @returns {boolean} True when at least one matched descendant item exists.
 */
function hasMatchedItem(container, matchedItems) {
    for (const item of container.querySelectorAll('[data-us-item]')) {
        if (matchedItems.has(item)) {
            return true;
        }
    }
    return false;
}

/**
 * Creates the controller for cross-category User Settings filtering search,
 * snapshot-preserving disclosure/drawer expansion, empty state toggling,
 * Escape/clear handling, and tab-click search exit.
 * @param {object} options Controller dependencies.
 * @param {Element | null} options.root `#user-settings-block` root element.
 * @param {HTMLInputElement | null} options.input `#settingsSearch` input element.
 * @param {HTMLElement | null} [options.clearButton] `#settingsSearchClear` button.
 * @param {HTMLElement | null} [options.emptyState] `#us_search_empty` container.
 * @param {HTMLElement | null} [options.emptyClearButton] `#us_search_empty_clear` button.
 * @param {object | null} [options.uiController] User Settings UI controller instance.
 * @returns {object} Search controller API.
 */
export function createSettingSearchController({
    root,
    input,
    clearButton = null,
    emptyState = null,
    emptyClearButton = null,
    uiController = null,
} = {}) {
    let snapshot = null;
    let initialized = false;
    let cleanupFns = [];

    function isSearching() {
        return snapshot !== null || Boolean(root?.classList?.contains('is-searching'));
    }

    function captureSnapshotIfNeeded() {
        if (snapshot !== null || !root) {
            return;
        }

        const activeCategory = typeof uiController?.getActiveCategory === 'function'
            ? uiController.getActiveCategory()
            : null;

        const detailsStates = new Map();
        for (const details of root.querySelectorAll('details')) {
            detailsStates.set(details, Boolean(details.open));
        }

        const drawerStates = new Map();
        for (const drawer of root.querySelectorAll('.inline-drawer')) {
            drawerStates.set(drawer, readInlineDrawerState(drawer));
        }

        snapshot = {
            activeCategory,
            detailsStates,
            drawerStates,
        };
    }

    function exitSearch({ restoreCategory = true, clearInputValue = true } = {}) {
        if (clearInputValue && input) {
            input.value = '';
        }
        if (clearButton) {
            clearButton.hidden = true;
        }
        if (emptyState) {
            emptyState.hidden = true;
        }

        if (!root) {
            snapshot = null;
            return;
        }

        const savedSnapshot = snapshot;
        const wasSearching = savedSnapshot !== null || root.classList.contains('is-searching');
        snapshot = null;

        if (!wasSearching) {
            return;
        }

        root.classList.remove('is-searching');

        for (const el of root.querySelectorAll('[data-us-search-hidden]')) {
            el.removeAttribute('data-us-search-hidden');
        }

        if (savedSnapshot) {
            for (const [details, wasOpen] of savedSnapshot.detailsStates) {
                details.open = wasOpen;
            }
            for (const state of savedSnapshot.drawerStates.values()) {
                restoreInlineDrawerState(state);
            }
        }

        if (
            restoreCategory
            && savedSnapshot?.activeCategory
            && typeof uiController?.activateCategory === 'function'
        ) {
            uiController.activateCategory(savedSnapshot.activeCategory);
        }

        if (typeof uiController?.refreshVisibility === 'function') {
            uiController.refreshVisibility();
        }
    }

    function clear({ restoreCategory = true } = {}) {
        exitSearch({ restoreCategory, clearInputValue: true });
    }

    function applyQuery(query) {
        if (!root) {
            return;
        }

        const normalizedQuery = String(query ?? '');
        if (input && input.value !== normalizedQuery) {
            input.value = normalizedQuery;
        }

        const tokens = tokenizeQuery(normalizedQuery);
        if (tokens.length === 0) {
            exitSearch({ restoreCategory: true, clearInputValue: false });
            return;
        }

        captureSnapshotIfNeeded();

        root.classList.add('is-searching');
        if (clearButton) {
            clearButton.hidden = false;
        }

        const panels = Array.from(root.querySelectorAll('[role="tabpanel"][data-us-category]'));
        const matchedItems = new Set();

        for (const panel of panels) {
            for (const item of panel.querySelectorAll('[data-us-item]')) {
                if (isElementEnvHidden(item, panel)) {
                    item.setAttribute('data-us-search-hidden', 'true');
                    continue;
                }
                const haystack = getItemSearchableText(item);
                const matched = tokens.every((token) => haystack.includes(token));
                if (matched) {
                    item.removeAttribute('data-us-search-hidden');
                    matchedItems.add(item);
                } else {
                    item.setAttribute('data-us-search-hidden', 'true');
                }
            }
        }

        for (const drawer of root.querySelectorAll('.inline-drawer')) {
            const isItem = drawer.hasAttribute('data-us-item');
            const hasMatch = matchedItems.has(drawer) || hasMatchedItem(drawer, matchedItems);
            if (hasMatch) {
                if (!isItem) {
                    drawer.removeAttribute('data-us-search-hidden');
                }
                openEnclosingInlineDrawers(drawer, root);
            } else {
                if (!isItem) {
                    drawer.setAttribute('data-us-search-hidden', 'true');
                }
                restoreInlineDrawerState(snapshot?.drawerStates.get(drawer));
            }
        }

        for (const card of root.querySelectorAll('.luker-us-card')) {
            if (hasMatchedItem(card, matchedItems)) {
                card.removeAttribute('data-us-search-hidden');
                card.removeAttribute('data-us-card-empty');
            } else {
                card.setAttribute('data-us-search-hidden', 'true');
            }
        }

        for (const details of root.querySelectorAll('details')) {
            if (hasMatchedItem(details, matchedItems)) {
                details.removeAttribute('data-us-search-hidden');
                details.removeAttribute('data-us-card-empty');
                if (!details.open) {
                    details.open = true;
                }
            } else {
                details.setAttribute('data-us-search-hidden', 'true');
                if (snapshot?.detailsStates.has(details)) {
                    details.open = snapshot.detailsStates.get(details);
                }
            }
        }

        for (const panel of panels) {
            if (hasMatchedItem(panel, matchedItems)) {
                panel.hidden = false;
                panel.removeAttribute('data-us-search-hidden');
            } else {
                panel.hidden = true;
                panel.setAttribute('data-us-search-hidden', 'true');
            }
        }

        if (emptyState) {
            emptyState.hidden = matchedItems.size > 0;
        }

        if (typeof uiController?.syncCustomCssVisibility === 'function') {
            uiController.syncCustomCssVisibility();
        }
    }

    function destroy() {
        for (const cleanup of cleanupFns) {
            cleanup();
        }
        cleanupFns = [];
        if (typeof uiController?.setCategorySelectInterceptor === 'function') {
            uiController.setCategorySelectInterceptor(null);
        }
        if (typeof uiController?.setVisibilityChangeListener === 'function') {
            uiController.setVisibilityChangeListener(null);
        }
        initialized = false;
    }

    function init() {
        if (!root || !input) {
            return api;
        }
        if (initialized) {
            destroy();
        }

        const onInputChange = () => {
            applyQuery(input.value);
        };

        const onInputKeyDown = (event) => {
            if (event.key !== 'Escape') {
                return;
            }
            if (String(input.value ?? '').trim() === '') {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            clear();
        };

        const onClearClick = () => {
            clear();
            if (typeof input.focus === 'function') {
                input.focus();
            }
        };

        for (const eventName of ['input', 'search', 'change']) {
            input.addEventListener(eventName, onInputChange);
        }
        input.addEventListener('keydown', onInputKeyDown);
        cleanupFns.push(() => {
            for (const eventName of ['input', 'search', 'change']) {
                input.removeEventListener(eventName, onInputChange);
            }
            input.removeEventListener('keydown', onInputKeyDown);
        });

        if (clearButton) {
            clearButton.addEventListener('click', onClearClick);
            cleanupFns.push(() => {
                clearButton.removeEventListener('click', onClearClick);
            });
        }

        if (emptyClearButton) {
            emptyClearButton.addEventListener('click', onClearClick);
            cleanupFns.push(() => {
                emptyClearButton.removeEventListener('click', onClearClick);
            });
        }

        if (typeof uiController?.setCategorySelectInterceptor === 'function') {
            uiController.setCategorySelectInterceptor(() => {
                if (isSearching()) {
                    clear({ restoreCategory: false });
                }
            });
        }

        if (typeof uiController?.setVisibilityChangeListener === 'function') {
            uiController.setVisibilityChangeListener(() => {
                if (isSearching()) {
                    applyQuery(input.value);
                }
            });
        }

        if (String(input.value ?? '').trim() !== '') {
            applyQuery(input.value);
        } else {
            if (clearButton) {
                clearButton.hidden = true;
            }
            if (emptyState) {
                emptyState.hidden = true;
            }
        }

        initialized = true;
        return api;
    }

    const api = {
        init,
        destroy,
        applyQuery,
        clear,
        isSearching,
    };

    return api;
}
