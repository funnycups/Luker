export const USER_SETTINGS_CATEGORIES = Object.freeze([
    'appearance',
    'chat',
    'notifications',
    'characters',
    'advanced',
]);

export const DEFAULT_USER_SETTINGS_CATEGORY = 'appearance';

const DOCS_ORIGIN = 'https://luker.cups.moe';
const DOCS_PATH = 'core/settings/user-settings.html';
const NARROW_VIEWPORT_QUERY = '(max-width: 1000px)';
const HOVER_POINTER_QUERY = '(hover: hover)';

/**
 * Resolves the localized documentation URL for User Settings additions.
 * @param {string} locale Current locale identifier.
 * @returns {string} Absolute documentation URL.
 */
export function resolveUserSettingsDocsUrl(locale) {
    const normalized = String(locale ?? '').trim().toLowerCase().replace(/_/g, '-');
    if (
        normalized === 'zh-cn'
        || normalized.startsWith('zh-cn-')
        || normalized === 'zh-sg'
        || normalized.startsWith('zh-hans')
    ) {
        return `${DOCS_ORIGIN}/zh-CN/${DOCS_PATH}`;
    }
    if (
        normalized === 'zh-tw'
        || normalized.startsWith('zh-tw-')
        || normalized === 'zh-hk'
        || normalized.startsWith('zh-hk-')
        || normalized === 'zh-mo'
        || normalized.startsWith('zh-mo-')
        || normalized.startsWith('zh-hant')
    ) {
        return `${DOCS_ORIGIN}/zh-TW/${DOCS_PATH}`;
    }
    return `${DOCS_ORIGIN}/${DOCS_PATH}`;
}

/**
 * Checks whether an element or a non-structural ancestor within `panelRoot`
 * is hidden by environment pruning or runtime visibility gating.
 * Never reads `offsetParent` so inactive category panels and closed
 * disclosures remain inspectable.
 * @param {Element | null | undefined} el Target element to inspect.
 * @param {Element | null} [panelRoot=null] Optional ancestor boundary (excluded).
 * @returns {boolean} True when hidden by environment or runtime rules.
 */
export function isElementEnvHidden(el, panelRoot = null) {
    if (!el || typeof el.getAttribute !== 'function') {
        return true;
    }

    let current = el;
    while (current && current !== panelRoot) {
        if (current.getAttribute?.('data-us-env-hidden') === 'true') {
            return true;
        }

        const isSelf = current === el;
        const tag = String(current.tagName || '').toUpperCase();

        if (current.hasAttribute?.('hidden')) {
            const isStructuralAncestor = !isSelf && (tag === 'DETAILS' || tag === 'SECTION');
            if (!isStructuralAncestor) {
                return true;
            }
        }

        if (current.style?.display === 'none') {
            const isDrawerContent = !isSelf && current.classList?.contains('inline-drawer-content');
            if (!isDrawerContent) {
                return true;
            }
        }

        current = current.parentElement;
    }

    return false;
}

function setAttributeIfChanged(el, name, value) {
    if (el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
    }
}

function setPresenceAttributeIfChanged(el, name, enabled, value = 'true') {
    if (enabled) {
        if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
        }
    } else if (el.hasAttribute(name)) {
        el.removeAttribute(name);
    }
}

function setTextContentIfChanged(el, value) {
    if (el.textContent !== value) {
        el.textContent = value;
    }
}

/**
 * Finds an element by ID scoped within `rootEl`.
 * @param {Element | null} rootEl Root container element.
 * @param {string} id Element ID.
 * @returns {Element | null} Matching element inside `rootEl`, or null.
 */
function findElementByIdInRoot(rootEl, id) {
    if (!rootEl || !id) {
        return null;
    }
    const doc = rootEl.ownerDocument;
    if (doc && typeof doc.getElementById === 'function') {
        const candidate = doc.getElementById(id);
        if (candidate && (candidate === rootEl || rootEl.contains(candidate))) {
            return candidate;
        }
    }
    for (const candidate of rootEl.querySelectorAll('[id]')) {
        if (candidate.id === id) {
            return candidate;
        }
    }
    return null;
}

/**
 * Opens any enclosing `.inline-drawer` ancestors up to `rootEl`.
 * @param {Element} target Target element inside `rootEl`.
 * @param {Element} rootEl Root container element.
 */
export function openEnclosingInlineDrawers(target, rootEl) {
    if (!target || !rootEl || typeof target.closest !== 'function') {
        return;
    }
    let drawer = target.closest('.inline-drawer');
    while (drawer && rootEl.contains(drawer)) {
        const content = Array.from(drawer.children || []).find(
            (child) => child.classList?.contains('inline-drawer-content'),
        );
        if (content && content.style.display !== 'block') {
            content.style.display = 'block';
        }
        const header = Array.from(drawer.children || []).find(
            (child) => child.classList?.contains('inline-drawer-header'),
        );
        const icon = header?.querySelector?.('.inline-drawer-icon') ?? null;
        if (icon) {
            icon.classList.remove('down', 'fa-circle-chevron-down');
            icon.classList.add('up', 'fa-circle-chevron-up');
        }
        drawer = drawer.parentElement?.closest?.('.inline-drawer') ?? null;
    }
}

/**
 * Subscribes to a MediaQueryList using `addEventListener` with legacy `addListener` fallback.
 * @param {MediaQueryList | null} mql Media query list.
 * @param {Function} handler Change listener.
 * @returns {() => void} Cleanup callback.
 */
function subscribeMediaQuery(mql, handler) {
    if (!mql || typeof handler !== 'function') {
        return () => {};
    }
    if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', handler);
        return () => {
            if (typeof mql.removeEventListener === 'function') {
                mql.removeEventListener('change', handler);
            }
        };
    }
    if (typeof mql.addListener === 'function') {
        mql.addListener(handler);
        return () => {
            if (typeof mql.removeListener === 'function') {
                mql.removeListener(handler);
            }
        };
    }
    return () => {};
}

/**
 * Creates the controller managing category tabs, keyboard navigation,
 * split environment pruning, empty-card/badge synchronization, Custom CSS
 * disclosure callbacks, and localized docs link resolution.
 * @param {object} options Controller dependencies.
 * @param {Element | null} options.root `#user-settings-block` element.
 * @param {Window | object} [options.win] Window-like environment object.
 * @param {() => boolean} [options.isMobileFn] Mobile device predicate.
 * @param {() => string} [options.getLocaleFn] Locale getter.
 * @param {(() => void) | null} [options.onCustomCssVisible] Custom CSS visibility callback.
 * @param {((categoryId: string) => void) | null} [options.onTabSelected] Optional tab selection observer.
 * @returns {object} Controller API.
 */
export function createUserSettingsUiController({
    root,
    win,
    isMobileFn = () => false,
    getLocaleFn = () => '',
    onCustomCssVisible = null,
    onTabSelected = null,
} = {}) {
    const resolvedWin = win || root?.ownerDocument?.defaultView || globalThis.window;

    let activeCategory = DEFAULT_USER_SETTINGS_CATEGORY;
    let customCssVisibleCallback = typeof onCustomCssVisible === 'function' ? onCustomCssVisible : null;
    let categorySelectInterceptor = null;
    let visibilityChangeListener = null;
    let initialized = false;
    let suppressNextCustomToggle = false;
    let silentToggleTimer = null;

    let tablistEl = null;
    let panelsContainerEl = null;
    let customDisclosureEl = null;
    let drawerObserver = null;
    let cleanupFns = [];

    function getTabs() {
        if (!root) return [];
        return Array.from(root.querySelectorAll('[role="tab"][data-us-category-tab]'));
    }

    function getPanels() {
        if (!root) return [];
        return Array.from(root.querySelectorAll('[role="tabpanel"][data-us-category]'));
    }

    function isSearching() {
        return Boolean(root?.classList?.contains('is-searching'));
    }

    function notifyCustomCssVisible() {
        if (typeof customCssVisibleCallback === 'function') {
            customCssVisibleCallback();
        }
    }

    function isCustomCssCurrentlyVisible() {
        if (!root || !root.classList.contains('openDrawer')) {
            return false;
        }
        if (!customDisclosureEl?.open) {
            return false;
        }
        const appearancePanel = customDisclosureEl.closest?.('[data-us-category]')
            ?? findElementByIdInRoot(root, 'us_panel_appearance');
        if (!appearancePanel || appearancePanel.hidden || appearancePanel.hasAttribute('data-us-search-hidden')) {
            return false;
        }
        if (
            customDisclosureEl.hasAttribute('data-us-search-hidden')
            || customDisclosureEl.hasAttribute('data-us-env-hidden')
            || customDisclosureEl.hasAttribute('data-us-card-empty')
        ) {
            return false;
        }
        const customCssBlock = findElementByIdInRoot(root, 'CustomCSS-block');
        if (!customCssBlock) {
            return false;
        }
        const customCssCard = customCssBlock.closest?.('.luker-us-card') ?? null;
        if (
            customCssCard
            && (
                customCssCard.hasAttribute('data-us-search-hidden')
                || customCssCard.hasAttribute('data-us-card-empty')
                || customCssCard.hasAttribute('data-us-env-hidden')
            )
        ) {
            return false;
        }
        if (
            customCssBlock.hasAttribute('data-us-search-hidden')
            || isElementEnvHidden(customCssBlock, appearancePanel)
        ) {
            return false;
        }
        return true;
    }

    function syncCustomCssVisibility() {
        if (!isCustomCssCurrentlyVisible()) {
            return false;
        }
        notifyCustomCssVisible();
        return true;
    }

    function clearSilentToggleTimer() {
        if (silentToggleTimer !== null) {
            clearTimeout(silentToggleTimer);
            silentToggleTimer = null;
        }
        suppressNextCustomToggle = false;
    }

    function scheduleSilentToggleSuppression() {
        clearSilentToggleTimer();
        suppressNextCustomToggle = true;
        // Native HTMLDetailsElement queues `toggle` asynchronously after `.open = true`.
        silentToggleTimer = setTimeout(() => {
            suppressNextCustomToggle = false;
            silentToggleTimer = null;
        }, 0);
    }

    function setCustomDisclosureOpenSilently() {
        if (!customDisclosureEl || customDisclosureEl.open) {
            return;
        }
        customDisclosureEl.open = true;
        scheduleSilentToggleSuppression();
    }

    function syncTabsAndPanels() {
        for (const tab of getTabs()) {
            const isSelected = tab.dataset.usCategoryTab === activeCategory;
            setAttributeIfChanged(tab, 'aria-selected', isSelected ? 'true' : 'false');
            setAttributeIfChanged(tab, 'tabindex', isSelected ? '0' : '-1');
        }
        if (!isSearching()) {
            for (const panel of getPanels()) {
                const shouldHide = panel.dataset.usCategory !== activeCategory;
                if (panel.hidden !== shouldHide) {
                    panel.hidden = shouldHide;
                }
            }
        }
    }

    function readEnvironmentFlags() {
        const hasMatchMedia = typeof resolvedWin?.matchMedia === 'function';
        const narrowMql = hasMatchMedia ? resolvedWin.matchMedia(NARROW_VIEWPORT_QUERY) : null;
        const hoverMql = hasMatchMedia ? resolvedWin.matchMedia(HOVER_POINTER_QUERY) : null;
        const isNarrowViewport = Boolean(narrowMql?.matches);
        const hasHoverPointer = Boolean(hoverMql?.matches);
        const isMobileDevice = Boolean(typeof isMobileFn === 'function' ? isMobileFn() : false);
        const isAndroidApp = Boolean(
            resolvedWin
            && typeof resolvedWin.LukerAndroid === 'object'
            && resolvedWin.LukerAndroid !== null,
        );
        return {
            isNarrowViewport,
            hasHoverPointer,
            isMobileDevice,
            isAndroidApp,
        };
    }

    function applyEnvironmentPruning() {
        if (!root) return;
        const {
            isNarrowViewport,
            hasHoverPointer,
            isMobileDevice,
            isAndroidApp,
        } = readEnvironmentFlags();

        const gatedElements = root.querySelectorAll('[data-us-viewport], [data-us-device], [data-us-pointer]');
        for (const el of gatedElements) {
            let visible = true;

            if (el.hasAttribute('data-us-viewport')) {
                const mode = el.getAttribute('data-us-viewport');
                if (mode === 'wide') {
                    visible = visible && !isNarrowViewport && !isAndroidApp;
                } else if (mode === 'narrow') {
                    visible = visible && isNarrowViewport;
                }
            }

            if (el.hasAttribute('data-us-device')) {
                const device = el.getAttribute('data-us-device');
                if (device === 'desktop') {
                    visible = visible && !isMobileDevice;
                } else if (device === 'mobile') {
                    visible = visible && isMobileDevice;
                }
            }

            if (el.hasAttribute('data-us-pointer')) {
                const pointer = el.getAttribute('data-us-pointer');
                if (pointer === 'hover') {
                    visible = visible && !isMobileDevice && hasHoverPointer;
                }
            }

            setPresenceAttributeIfChanged(el, 'data-us-env-hidden', !visible);
        }
    }

    function syncEmptyCardsAndDisclosures() {
        if (!root) return;

        for (const card of root.querySelectorAll('.luker-us-card')) {
            if (card.hasAttribute('data-us-card-static')) {
                continue;
            }
            const items = Array.from(card.querySelectorAll('[data-us-item]'));
            if (items.length === 0) {
                continue;
            }
            const panel = card.closest('[data-us-category]') || root;
            const hasVisibleItem = items.some((item) => !isElementEnvHidden(item, panel));
            setPresenceAttributeIfChanged(card, 'data-us-card-empty', !hasVisibleItem);
        }

        for (const details of root.querySelectorAll('details.luker-us-more')) {
            const panel = details.closest('[data-us-category]') || root;
            const items = Array.from(details.querySelectorAll('[data-us-item]'));
            const visibleCount = items.filter((item) => !isElementEnvHidden(item, panel)).length;

            const badge = details.querySelector(':scope > summary .luker-us-more-count')
                ?? details.querySelector('summary .luker-us-more-count');
            if (badge) {
                setTextContentIfChanged(badge, String(visibleCount));
            }

            setPresenceAttributeIfChanged(details, 'data-us-card-empty', visibleCount === 0);
        }
    }

    function refreshVisibility() {
        if (!root) return;
        applyEnvironmentPruning();
        syncTabsAndPanels();
        syncEmptyCardsAndDisclosures();
        syncCustomCssVisibility();
    }

    function activateCategory(categoryId) {
        if (!root || !USER_SETTINGS_CATEGORIES.includes(categoryId)) {
            return false;
        }
        const tabs = getTabs();
        const hasMatchingTab = tabs.some((tab) => tab.dataset.usCategoryTab === categoryId);
        if (!hasMatchingTab) {
            return false;
        }

        const previousCategory = activeCategory;
        activeCategory = categoryId;
        syncTabsAndPanels();

        if (panelsContainerEl && previousCategory !== categoryId) {
            panelsContainerEl.scrollTop = 0;
        }

        syncCustomCssVisibility();

        return true;
    }

    function selectCategoryFromUser(categoryId) {
        if (typeof categorySelectInterceptor === 'function') {
            categorySelectInterceptor(categoryId);
        }
        const activated = activateCategory(categoryId);
        if (activated && typeof onTabSelected === 'function') {
            onTabSelected(categoryId);
        }
        return activated;
    }

    function revealControl(targetOrId, { switchTab = true, scroll = true } = {}) {
        if (!root) {
            return false;
        }

        let target = null;
        if (typeof targetOrId === 'string') {
            target = findElementByIdInRoot(root, targetOrId);
        } else if (targetOrId && targetOrId.nodeType === 1) {
            target = (targetOrId === root || root.contains(targetOrId)) ? targetOrId : null;
        }

        if (!target) {
            return false;
        }

        const panel = target.closest('[data-us-category]');
        const categoryId = panel?.dataset?.usCategory || null;
        let touchesCustomDisclosure = false;

        let details = target.closest('details');
        while (details && root.contains(details)) {
            if (details === customDisclosureEl) {
                touchesCustomDisclosure = true;
                setCustomDisclosureOpenSilently();
            } else if (!details.open) {
                details.open = true;
            }
            details = details.parentElement?.closest?.('details') ?? null;
        }

        openEnclosingInlineDrawers(target, root);

        if (switchTab !== false && categoryId) {
            activateCategory(categoryId);
        } else if (touchesCustomDisclosure) {
            syncCustomCssVisibility();
        }

        if (scroll !== false && (!panel || !panel.hidden) && typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ block: 'nearest' });
        }

        return true;
    }

    function syncDocsLink() {
        if (!root) {
            return resolveUserSettingsDocsUrl('');
        }
        const locale = typeof getLocaleFn === 'function' ? getLocaleFn() : '';
        const url = resolveUserSettingsDocsUrl(locale);
        const docsLink = findElementByIdInRoot(root, 'user_settings_docs_link');
        if (docsLink) {
            setAttributeIfChanged(docsLink, 'href', url);
        }
        return url;
    }

    function setOnCustomCssVisible(cb) {
        customCssVisibleCallback = typeof cb === 'function' ? cb : null;
    }

    function setCategorySelectInterceptor(cb) {
        categorySelectInterceptor = typeof cb === 'function' ? cb : null;
    }

    function setVisibilityChangeListener(cb) {
        visibilityChangeListener = typeof cb === 'function' ? cb : null;
    }

    function destroy() {
        clearSilentToggleTimer();
        for (const cleanup of cleanupFns) {
            cleanup();
        }
        cleanupFns = [];
        if (drawerObserver) {
            drawerObserver.disconnect();
            drawerObserver = null;
        }
        tablistEl = null;
        panelsContainerEl = null;
        customDisclosureEl = null;
        initialized = false;
    }

    function init() {
        if (!root) {
            return api;
        }
        if (initialized) {
            destroy();
        }

        activeCategory = DEFAULT_USER_SETTINGS_CATEGORY;
        tablistEl = root.querySelector('[role="tablist"]');
        panelsContainerEl = root.querySelector('.luker-us-panels');
        customDisclosureEl = findElementByIdInRoot(root, 'us_appearance_custom');

        if (tablistEl) {
            const onTablistClick = (event) => {
                const tab = event.target?.closest?.('[role="tab"][data-us-category-tab]');
                if (!tab || !tablistEl?.contains(tab)) {
                    return;
                }
                const categoryId = tab.dataset.usCategoryTab;
                if (!categoryId) {
                    return;
                }
                selectCategoryFromUser(categoryId);
            };

            const onTablistKeyDown = (event) => {
                const tabs = getTabs();
                if (tabs.length === 0) {
                    return;
                }
                const activeEl = root.ownerDocument?.activeElement ?? null;
                let currentIndex = tabs.indexOf(activeEl);
                if (currentIndex === -1) {
                    currentIndex = tabs.findIndex((tab) => tab.dataset.usCategoryTab === activeCategory);
                }
                if (currentIndex === -1) {
                    currentIndex = 0;
                }

                let nextIndex = null;
                switch (event.key) {
                    case 'ArrowLeft':
                    case 'ArrowUp':
                        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
                        break;
                    case 'ArrowRight':
                    case 'ArrowDown':
                        nextIndex = (currentIndex + 1) % tabs.length;
                        break;
                    case 'Home':
                        nextIndex = 0;
                        break;
                    case 'End':
                        nextIndex = tabs.length - 1;
                        break;
                    default:
                        return;
                }

                event.preventDefault();
                const nextTab = tabs[nextIndex];
                const nextCategory = nextTab?.dataset?.usCategoryTab;
                if (!nextCategory) {
                    return;
                }
                selectCategoryFromUser(nextCategory);
                if (typeof nextTab.focus === 'function') {
                    nextTab.focus();
                }
            };

            tablistEl.addEventListener('click', onTablistClick);
            tablistEl.addEventListener('keydown', onTablistKeyDown);
            cleanupFns.push(() => {
                tablistEl?.removeEventListener('click', onTablistClick);
                tablistEl?.removeEventListener('keydown', onTablistKeyDown);
            });
        }

        if (customDisclosureEl) {
            const onCustomToggle = () => {
                if (suppressNextCustomToggle) {
                    suppressNextCustomToggle = false;
                    return;
                }
                syncCustomCssVisibility();
            };
            customDisclosureEl.addEventListener('toggle', onCustomToggle);
            cleanupFns.push(() => {
                customDisclosureEl?.removeEventListener('toggle', onCustomToggle);
            });
        }

        if (typeof resolvedWin?.matchMedia === 'function') {
            const onMediaChange = () => {
                refreshVisibility();
                if (typeof visibilityChangeListener === 'function') {
                    visibilityChangeListener();
                }
            };
            cleanupFns.push(
                subscribeMediaQuery(resolvedWin.matchMedia(NARROW_VIEWPORT_QUERY), onMediaChange),
                subscribeMediaQuery(resolvedWin.matchMedia(HOVER_POINTER_QUERY), onMediaChange),
            );
        }

        const MutationObserverClass = resolvedWin?.MutationObserver || globalThis.MutationObserver;
        if (typeof MutationObserverClass === 'function') {
            let wasOpen = root.classList.contains('openDrawer');
            drawerObserver = new MutationObserverClass(() => {
                const isOpen = root.classList.contains('openDrawer');
                if (isOpen && !wasOpen) {
                    refreshVisibility();
                }
                wasOpen = isOpen;
            });
            drawerObserver.observe(root, { attributes: true, attributeFilter: ['class'] });
        }

        const draftNotice = findElementByIdInRoot(root, 'customCSS_draft_notice');
        if (customDisclosureEl?.open) {
            // Suppress any in-flight native `toggle` macrotask queued just before `init()`.
            scheduleSilentToggleSuppression();
        } else if (draftNotice && !draftNotice.classList.contains('displayNone') && customDisclosureEl) {
            setCustomDisclosureOpenSilently();
        }

        refreshVisibility();
        syncDocsLink();

        initialized = true;
        return api;
    }

    const api = {
        init,
        destroy,
        getActiveCategory: () => activeCategory,
        activateCategory,
        refreshVisibility,
        revealControl,
        syncCustomCssVisibility,
        syncDocsLink,
        setOnCustomCssVisible,
        setCategorySelectInterceptor,
        setVisibilityChangeListener,
    };

    return api;
}
