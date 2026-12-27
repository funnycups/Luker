/**
 * Shared module between login and main app.
 * Be careful what you import!
 */

const buttonSelectors = [
    '.menu_button',
    '.right_menu_button',
    '.mes_button',
    '.drawer-icon',
    '.inline-drawer-icon',
    '.swipe_left',
    '.swipe_right',
    '.character_select',
    '.tags .tag',
    '.jg-menu .jg-button',
    '.bg_example .mobile-only-menu-toggle',
    '.paginationjs-pages li a',
    '#show_more_messages',
].join(', ');

const listSelectors = [
    '.options-content',
    '.list-group',
    '#rm_print_characters_block',
    '#rm_group_members',
    '#rm_group_add_members',
    '.tag_view_list_tags',
    '.secretKeyManagerList',
    '.recentChatList',
    '.dataMaidCategoryContent',
    '#userList',
    '.bg_list',
].join(', ');

const listItemSelectors = [
    '.options-content .list-group-item',
    '.list-group .list-group-item',
    '#rm_print_characters_block .entity_block',
    '#rm_group_members .group_member',
    '#rm_group_add_members .group_member',
    '.tag_view_list_tags .tag_view_item',
    '.secretKeyManagerList .secretKeyManagerItem',
    '.recentChatList .recentChat',
    '.dataMaidCategoryContent .dataMaidItem',
    '#userList .userSelect',
    '.bg_list .bg_example',
].join(', ');

const toolbarSelectors = [
    '.jg-menu',
].join(', ');

const tabListSelectors = [
    '#bg_tabs .bg_tabs_list',
].join(', ');

const tabItemSelectors = [
    '#bg_tabs .bg_tabs_list .bg_tab_button',
].join(', ');

/** @type {Array<[string, string]>} Ordered from lowest to highest precedence (later rules win). */
const a11yRuleEntries = [
    [buttonSelectors, 'button'],
    [listSelectors, 'list'],
    [listItemSelectors, 'listitem'],
    [toolbarSelectors, 'toolbar'],
    [tabListSelectors, 'tablist'],
    [tabItemSelectors, 'tab'],
    ['#toast-container .toast', 'status'],
];

const compositeA11ySelector = a11yRuleEntries.map(([selector]) => selector).join(', ');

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
 * Assigns the highest-precedence matching ARIA role to a single element.
 * Walks rules in reverse order to preserve last-rule-wins semantics.
 * @param {Element} node
 */
function applyA11yRoleToNode(node) {
    for (let i = a11yRuleEntries.length - 1; i >= 0; i -= 1) {
        const [selector, role] = a11yRuleEntries[i];
        if (node.matches(selector)) {
            if (node.getAttribute('role') !== role) {
                node.setAttribute('role', role);
            }
            return;
        }
    }
}

/**
 * Apply accessibility rules to an element and its descendants in a single pass.
 * @param {Element} element Element to process.
 */
function applyA11yRules(element) {
    try {
        applyA11yRoleToNode(element);
        if (element.childElementCount > 0) {
            const matched = element.querySelectorAll(compositeA11ySelector);
            for (let i = 0; i < matched.length; i += 1) {
                applyA11yRoleToNode(matched[i]);
            }
        }
    } catch (error) {
        console.error('Error applying accessibility rules to element:', element, error);
    }
}

function setAccessibilityObserver() {
    // Apply for existing elements
    applyA11yRules(document.body);

    // Setup observer for dynamic content
    const observer = new MutationObserver((mutationsList) => {
        /** @type {Set<Element>} */
        const addedRoots = new Set();
        for (let i = 0; i < mutationsList.length; i += 1) {
            const mutation = mutationsList[i];
            if (mutation.type !== 'childList') {
                continue;
            }
            for (const addedNode of mutation.addedNodes) {
                if (addedNode instanceof Element && addedNode.nodeType === Node.ELEMENT_NODE && addedNode.isConnected) {
                    addedRoots.add(addedNode);
                }
            }
        }

        if (addedRoots.size > 1) {
            for (const root of Array.from(addedRoots)) {
                if (hasAncestorInSet(root, addedRoots)) {
                    addedRoots.delete(root);
                }
            }
        }

        for (const root of addedRoots) {
            applyA11yRules(root);
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true,
    });
}

export function initAccessibility() {
    setAccessibilityObserver();
}
