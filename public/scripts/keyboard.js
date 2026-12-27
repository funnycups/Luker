/* All selectors that should act as interactables / keyboard buttons by default */
const interactableSelectors = [
    '.interactable', // Main interactable class for ALL interactable controls (can also be manually added in code, so that's why its listed here)
    '.custom_interactable', // Manually made interactable controls via code (see 'makeKeyboardInteractable()')
    '.menu_button', // General menu button in ST
    '.right_menu_button', // Button-likes in many menus
    '.drawer-icon', // Main "menu bar" icons
    '.inline-drawer-icon', // Buttons/icons inside the drawer menus
    '.paginationjs-pages li a', // Pagination buttons
    '.group_select, .character_select, .bogus_folder_select', // Cards to select char, group or folder in character list and other places
    '.swipe_picker_block', // Swipe picker entries in the swipe history popup
    '.avatar-container', // Persona list blocks
    '.tag .tag_remove', // Remove button in removable tags
    '.bg_example', // Background elements in the background menu
    '.bg_example .jg-button, .bg_example .mobile-only-menu-toggle', // The inline buttons on the backgrounds
    '#options a', // Option entries in the popup options menu
    '.mes_buttons .mes_button', // Small inline buttons on the chat messages
    '.extraMesButtons>div:not(.mes_button)', // The extra/extension buttons inline on the chat messages
    '.swipe_left, .swipe_right', // Swipe buttons on the last message
    '.stscript_btn', // STscript buttons in the chat bar
    '.luker-tag-chip', // clickable tag chips (e.g. world info keywords)
    '.avatar_load_preview', // Char display avatar selection
    '.bg_tabs_list .bg_tab_button', // Background tabs
    '.select_chat_block', // The blocks to select a past chat in the past chats menu
    '.select_chat_block .exportRawChatButton', // Export raw chat button in the past chats menu
    '.select_chat_block .exportChatButton', // Export chat button in the past chats menu
    '.select_chat_block .PastChat_cross', // Delete chat button in the past chats menu
    '.select_chat_block .renameChatButton', // The button to rename a past chat in the past chats menu
];

const supportsHasSelector = typeof globalThis.CSS?.supports === 'function' && globalThis.CSS.supports('selector(:has(*))');

// Composite selector combining all entries in `interactableSelectors`, kept in sync via
// `registerInteractableType`. Used by both `isKeyboardInteractable` and `getAllInteractables`
// so matching runs in a single pass instead of one call per selector.
let compositeInteractableSelector = interactableSelectors.join(', ');

export const INTERACTABLE_CONTROL_CLASS = 'interactable';
export const CUSTOM_INTERACTABLE_CONTROL_CLASS = 'custom_interactable';

export const NOT_FOCUSABLE_CONTROL_CLASS = 'not_focusable';
export const DISABLED_CONTROL_CLASS = 'disabled';

/** @type {WeakSet<Element>} */
const selfMutatedClassTargets = new WeakSet();
/** @type {WeakSet<Element>} */
const scrollResetBoundContainers = new WeakSet();

/**
 * Checks whether an element has an ancestor already contained in `roots`.
 * @param {Element} el
 * @param {Set<Element>} roots
 * @returns {boolean}
 */
function hasAncestorInSet(el, roots) {
    let parent = el.parentElement;
    while (parent) {
        if (roots.has(parent)) {
            return true;
        }
        parent = parent.parentElement;
    }
    return false;
}

/**
 * Checks whether the only tokens added/removed between `oldClassValue` and `target.classList`
 * are internal interactable marker classes written by this module.
 * @param {Element} target
 * @param {string} oldClassValue
 * @returns {boolean}
 */
function isOnlyInternalInteractableClassDelta(target, oldClassValue) {
    const oldSet = new Set(oldClassValue.split(/\s+/).filter(Boolean));
    for (const token of target.classList) {
        if (!oldSet.has(token) && token !== INTERACTABLE_CONTROL_CLASS && token !== CUSTOM_INTERACTABLE_CONTROL_CLASS) {
            return false;
        }
    }
    for (const token of oldSet) {
        if (!target.classList.contains(token) && token !== INTERACTABLE_CONTROL_CLASS && token !== CUSTOM_INTERACTABLE_CONTROL_CLASS) {
            return false;
        }
    }
    return true;
}

/**
 * Matches extension menu option containers (`#extensionsMenu div:has(.extensionsMenuExtensionButton)`)
 * without polluting the global composite selector with a document-wide `:has()` check.
 * @param {Element} control
 * @returns {boolean}
 */
function isExtensionsMenuInteractable(control) {
    if (!supportsHasSelector || control.tagName !== 'DIV') {
        return false;
    }
    return Boolean(control.parentElement?.closest('#extensionsMenu'))
        && control.querySelector('.extensionsMenuExtensionButton') !== null;
}

/**
 * An observer that will check if any new interactables or scroll reset containers are added to the body
 * @type {MutationObserver}
 */
const observer = new MutationObserver(mutations => {
    /** @type {Set<Element>} */
    const subtreeRoots = new Set();
    /** @type {Set<Element>} */
    const selfOnlyTargets = new Set();

    for (let i = 0; i < mutations.length; i += 1) {
        const mutation = mutations[i];
        if (mutation.type === 'childList') {
            for (const node of mutation.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE && node instanceof Element && node.isConnected) {
                    subtreeRoots.add(node);
                }
            }
        } else if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
            const target = mutation.target;
            if (!(target instanceof Element) || !target.isConnected) {
                continue;
            }
            const oldClassValue = mutation.oldValue || '';
            if (didDescendantTabindexFlagsChange(target, oldClassValue)) {
                subtreeRoots.add(target);
                continue;
            }
            if (selfMutatedClassTargets.has(target)) {
                selfMutatedClassTargets.delete(target);
                if (isOnlyInternalInteractableClassDelta(target, oldClassValue)) {
                    continue;
                }
            }
            selfOnlyTargets.add(target);
        }
    }

    if (subtreeRoots.size > 1) {
        for (const root of Array.from(subtreeRoots)) {
            if (hasAncestorInSet(root, subtreeRoots)) {
                subtreeRoots.delete(root);
            }
        }
    }

    for (const root of subtreeRoots) {
        handleNodeChange(root);
    }

    for (const target of selfOnlyTargets) {
        if (subtreeRoots.size > 0 && (subtreeRoots.has(target) || hasAncestorInSet(target, subtreeRoots))) {
            continue;
        }
        handleSelfClassChange(target);
    }
});

/**
 * Checks whether a `class` attribute mutation toggled `disabled` or `not_focusable`,
 * which are the only flags whose value on `target` affects descendant `tabindex`.
 * @param {Element} target
 * @param {string} oldClassValue
 * @returns {boolean}
 */
function didDescendantTabindexFlagsChange(target, oldClassValue) {
    const oldTokens = oldClassValue.split(/\s+/);
    const oldHadDisabled = oldTokens.includes(DISABLED_CONTROL_CLASS);
    const oldHadNotFocusable = oldTokens.includes(NOT_FOCUSABLE_CONTROL_CLASS);
    const nowHasDisabled = target.classList.contains(DISABLED_CONTROL_CLASS);
    const nowHasNotFocusable = target.classList.contains(NOT_FOCUSABLE_CONTROL_CLASS);
    return oldHadDisabled !== nowHasDisabled || oldHadNotFocusable !== nowHasNotFocusable;
}

/**
 * Reacts to a non-cascading `class` attribute change on `target` itself.
 * @param {Element} target
 */
function handleSelfClassChange(target) {
    if (isKeyboardInteractable(target)) {
        applyInteractableState(target, true);
    }
    if (target.classList.contains('scroll-reset-container')) {
        applyScrollResetBehavior(target);
    }
}

/**
 * Function to handle node changes (added or modified nodes)
 * @param {Element} node
 */
function handleNodeChange(node) {
    if (node.nodeType === Node.ELEMENT_NODE && node instanceof Element) {
        // Handle keyboard interactables
        if (isKeyboardInteractable(node)) {
            applyInteractableState(node, true);
        }
        if (node.childElementCount > 0) {
            initializeInteractables(node);
        }

        // Handle scroll reset containers
        if (node.classList.contains('scroll-reset-container')) {
            applyScrollResetBehavior(node);
        }
        if (node.childElementCount > 0) {
            initializeScrollResetBehaviors(node);
        }
    }
}

/**
 * Registers an interactable class (for example for an extension) and makes it keyboard interactable.
 * Optionally apply the 'not_focusable' and 'disabled' classes if needed.
 *
 * @param {string} interactableSelector - The CSS selector for the interactable (Supports class combinations, chained via dots like <c>tag.actionable</c>, and sub selectors)
 * @param {object} [options={}] - Optional settings for the interactable
 * @param {boolean} [options.disabledByDefault=false] - Whether interactables of this class should be disabled by default
 * @param {boolean} [options.notFocusableByDefault=false] - Whether interactables of this class should not be focusable by default
 */
export function registerInteractableType(interactableSelector, { disabledByDefault = false, notFocusableByDefault = false } = {}) {
    // Validate and query first so an invalid selector never corrupts `compositeInteractableSelector`.
    const interactables = document.querySelectorAll(interactableSelector);
    interactableSelectors.push(interactableSelector);
    compositeInteractableSelector = interactableSelectors.join(', ');

    if (disabledByDefault || notFocusableByDefault) {
        interactables.forEach(interactable => {
            if (disabledByDefault) interactable.classList.add(DISABLED_CONTROL_CLASS);
            if (notFocusableByDefault) interactable.classList.add(NOT_FOCUSABLE_CONTROL_CLASS);
        });
    }

    makeKeyboardInteractable(...interactables);
}

/**
 * Checks if the given control is a keyboard-enabled interactable.
 *
 * @param {Element} control - The control element to check
 * @returns {boolean} Returns true if the control is a keyboard interactable, false otherwise
 */
export function isKeyboardInteractable(control) {
    if (compositeInteractableSelector && control.matches(compositeInteractableSelector)) {
        return true;
    }
    return isExtensionsMenuInteractable(control);
}

/**
 * Check if the element or any parent element has 'disabled' or 'not_focusable' class.
 * @param {Element} el
 * @returns {boolean}
 */
function hasDisabledOrNotFocusableAncestor(el) {
    while (el) {
        if (el.classList.contains(NOT_FOCUSABLE_CONTROL_CLASS) || el.classList.contains(DISABLED_CONTROL_CLASS)) {
            return true;
        }
        el = el.parentElement;
    }
    return false;
}

/**
 * Applies keyboard interactable marker classes and tabindex state to one control.
 * @param {Element} interactable
 * @param {boolean} assumeInteractable - Skip redundant selector matching when already verified.
 */
function applyInteractableState(interactable, assumeInteractable) {
    // If this control doesn't have any of the classes, the caller wants a custom-enabled keyboard control.
    if (!assumeInteractable && !isKeyboardInteractable(interactable)) {
        selfMutatedClassTargets.add(interactable);
        interactable.classList.add(CUSTOM_INTERACTABLE_CONTROL_CLASS);
    }

    // Just for CSS styling and future reference, every keyboard interactable control should have a common class
    if (!interactable.classList.contains(INTERACTABLE_CONTROL_CLASS)) {
        selfMutatedClassTargets.add(interactable);
        interactable.classList.add(INTERACTABLE_CONTROL_CLASS);
    }

    // Set/remove the tabindex accordingly to the classes. Remembering if it had a custom value.
    if (!hasDisabledOrNotFocusableAncestor(interactable)) {
        if (!interactable.hasAttribute('tabindex')) {
            const tabIndex = interactable.getAttribute('data-original-tabindex') ?? '0';
            interactable.setAttribute('tabindex', tabIndex);
        }
    } else if (interactable.hasAttribute('tabindex')) {
        interactable.setAttribute('data-original-tabindex', interactable.getAttribute('tabindex'));
        interactable.removeAttribute('tabindex');
    }
}

/**
 * Makes all the given controls keyboard interactable and sets their state.
 * If the control doesn't have any of the classes, it will be set to a custom-enabled keyboard interactable.
 *
 * @param {Element[]} interactables - The controls to make interactable and set their state
 */
export function makeKeyboardInteractable(...interactables) {
    for (let i = 0; i < interactables.length; i += 1) {
        applyInteractableState(interactables[i], false);
    }
}

/**
 * Initializes the focusability of controls on the given element or the document
 *
 * @param {Element|Document} [element=document] - The element on which to initialize the interactable state. Defaults to the document.
 */
function initializeInteractables(element = document) {
    const interactables = getAllInteractables(element);
    for (let i = 0; i < interactables.length; i += 1) {
        applyInteractableState(interactables[i], true);
    }
}

/**
 * Queries all interactables within the given element based on the given selectors and returns them as an array
 *
 * @param {Element|Document} element - The element within which to query the interactables
 * @returns {HTMLElement[]} An array containing all the interactables that match the given selectors
 */
function getAllInteractables(element) {
    // Single composite querySelectorAll: walks the subtree once and matches all
    // registered selectors in one pass, instead of one full walk per selector.
    const matches = compositeInteractableSelector
        ? Array.from(element.querySelectorAll(compositeInteractableSelector))
        : [];
    if (!supportsHasSelector) {
        return matches;
    }

    /** @type {Element | null} */
    let extensionsMenuScope = null;
    if (element === document) {
        extensionsMenuScope = document.getElementById('extensionsMenu');
    } else if (element instanceof Element) {
        if (element.id === 'extensionsMenu' || element.closest('#extensionsMenu')) {
            extensionsMenuScope = element;
        } else {
            const menu = document.getElementById('extensionsMenu');
            if (menu && element.contains(menu)) {
                extensionsMenuScope = menu;
            }
        }
    }

    if (!extensionsMenuScope) {
        return matches;
    }

    const seen = new Set(matches);
    const menuItems = extensionsMenuScope.querySelectorAll('div:has(.extensionsMenuExtensionButton)');
    for (let i = 0; i < menuItems.length; i += 1) {
        const candidate = menuItems[i];
        if (!seen.has(candidate)) {
            seen.add(candidate);
            matches.push(candidate);
        }
    }
    return matches;
}

/**
 * Function to apply scroll reset behavior to a container
 * @param {Element} container - The container
 */
const applyScrollResetBehavior = (container) => {
    if (scrollResetBoundContainers.has(container)) {
        return;
    }
    scrollResetBoundContainers.add(container);
    container.addEventListener('focusout', (e) => {
        setTimeout(() => {
            const focusedElement = document.activeElement;
            if (!container.contains(focusedElement)) {
                container.scrollTop = 0;
                container.scrollLeft = 0;
            }
        }, 0);
    });
};

/**
 * Initializes the scroll reset behavior on the given element or the document
 *
 * @param {Element|Document} [element=document] - The element on which to initialize the scroll reset behavior. Defaults to the document.
 */
function initializeScrollResetBehaviors(element = document) {
    const scrollResetContainers = element.querySelectorAll('.scroll-reset-container');
    scrollResetContainers.forEach(container => applyScrollResetBehavior(container));
}

/**
 * Handles keydown events on the document to trigger click on Enter key press for interactables
 *
 * @param {KeyboardEvent} event - The keyboard event
 */
function handleGlobalKeyDown(event) {
    if (event.key === 'Enter') {
        if (!(event.target instanceof HTMLElement))
            return;

        // Only count enter on this interactable if no modifier key is pressed
        if (event.altKey || event.ctrlKey || event.shiftKey)
            return;

        // Traverse up the DOM tree to find the actual interactable element
        let target = event.target;
        while (target && !isKeyboardInteractable(target)) {
            target = target.parentElement;
        }

        // Trigger click if a valid interactable is found and it's not disabled
        if (target && !target.classList.contains(DISABLED_CONTROL_CLASS)) {
            console.debug('Triggering click on keyboard-focused interactable control via Enter', target);
            target.click();
        }
    }
}

/**
 * Initializes several keyboard functionalities for ST
 */
export function initKeyboard() {
    // Start observing the body for added elements and attribute changes
    observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
        attributeOldValue: true,
    });

    // Initialize already existing controls
    initializeInteractables();
    initializeScrollResetBehaviors();

    // Add a global keydown listener
    document.addEventListener('keydown', handleGlobalKeyDown);
}
