// Root and stylesheet mutation watchers for native mobile system bar color sync.
// Filters out viewport-height and mobile-positioning inline mutations on <html>
// and coalesces theme/stylesheet mutations to a single animation frame.

const IGNORED_ROOT_STYLE_PROPERTIES = new Set(['--doc-height', 'position']);

/**
 * Builds a deterministic signature of `root`'s class and bar-relevant inline
 * style declarations, ignoring transient viewport/positioning properties.
 *
 * @param {HTMLElement | null | undefined} root
 * @returns {string}
 */
export function captureRootSystemBarsSignature(root) {
    if (!root) return '';
    const className = typeof root.className === 'string' ? root.className : '';
    const style = root.style;
    if (!style || typeof style.length !== 'number') {
        return className;
    }

    const entries = [];
    for (let i = 0; i < style.length; i++) {
        const prop = style[i];
        if (!prop || IGNORED_ROOT_STYLE_PROPERTIES.has(prop)) {
            continue;
        }
        const value = style.getPropertyValue(prop);
        const priority = style.getPropertyPriority(prop);
        entries.push(priority ? `${prop}:${value}!${priority}` : `${prop}:${value}`);
    }
    entries.sort();
    return `${className}\0${entries.join(';')}`;
}

/**
 * Checks whether any MutationRecord added or removed a `<style>` or `<link>` element.
 *
 * @param {MutationRecord[]} records
 * @returns {boolean}
 */
export function isHeadStyleMutation(records) {
    for (const record of records) {
        for (const node of record.addedNodes) {
            if (node?.nodeType === 1 && (node.tagName === 'STYLE' || node.tagName === 'LINK')) {
                return true;
            }
        }
        for (const node of record.removedNodes) {
            if (node?.nodeType === 1 && (node.tagName === 'STYLE' || node.tagName === 'LINK')) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Installs color-scheme, root attribute, and `<head>` stylesheet watchers that
 * trigger `onSync` without redundant synchronous reflows during mobile resize.
 *
 * @param {{
 *   doc?: Document,
 *   win?: Window | typeof globalThis,
 *   onSync: () => void,
 * }} options
 * @returns {{ markSynced: () => void, dispose: () => void }}
 */
export function installNativeSystemBarsWatchers({
    doc = globalThis.document,
    win = globalThis.window,
    onSync,
}) {
    const root = doc?.documentElement || null;
    let lastRootSignature = captureRootSystemBarsSignature(root);
    let scheduledRafId = 0;
    let microtaskQueued = false;
    let disposed = false;

    const cancelScheduled = () => {
        if (scheduledRafId && typeof win?.cancelAnimationFrame === 'function') {
            win.cancelAnimationFrame(scheduledRafId);
        }
        scheduledRafId = 0;
        microtaskQueued = false;
    };

    const runScheduledSync = () => {
        scheduledRafId = 0;
        microtaskQueued = false;
        if (disposed) return;
        lastRootSignature = captureRootSystemBarsSignature(root);
        onSync();
    };

    const scheduleSync = () => {
        if (disposed || scheduledRafId || microtaskQueued) return;
        if (typeof win?.requestAnimationFrame === 'function') {
            scheduledRafId = win.requestAnimationFrame(runScheduledSync);
            return;
        }
        microtaskQueued = true;
        queueMicrotask(runScheduledSync);
    };

    let colorSchemeQuery = null;
    const onColorSchemeChange = () => {
        if (disposed) return;
        cancelScheduled();
        lastRootSignature = captureRootSystemBarsSignature(root);
        onSync();
    };
    if (typeof win?.matchMedia === 'function') {
        colorSchemeQuery = win.matchMedia('(prefers-color-scheme: dark)');
        if (typeof colorSchemeQuery?.addEventListener === 'function') {
            colorSchemeQuery.addEventListener('change', onColorSchemeChange);
        }
    }

    let rootAttrObserver = null;
    let headStyleObserver = null;
    if (typeof MutationObserver === 'function' && doc) {
        if (root) {
            rootAttrObserver = new MutationObserver(() => {
                const nextSignature = captureRootSystemBarsSignature(root);
                if (nextSignature === lastRootSignature) {
                    return;
                }
                lastRootSignature = nextSignature;
                scheduleSync();
            });
            rootAttrObserver.observe(root, {
                attributes: true,
                attributeFilter: ['class', 'style'],
            });
        }
        if (doc.head) {
            headStyleObserver = new MutationObserver((records) => {
                if (isHeadStyleMutation(records)) {
                    scheduleSync();
                }
            });
            headStyleObserver.observe(doc.head, { childList: true });
        }
    }

    return {
        markSynced() {
            cancelScheduled();
            lastRootSignature = captureRootSystemBarsSignature(root);
        },
        dispose() {
            disposed = true;
            cancelScheduled();
            if (colorSchemeQuery && typeof colorSchemeQuery.removeEventListener === 'function') {
                colorSchemeQuery.removeEventListener('change', onColorSchemeChange);
            }
            rootAttrObserver?.disconnect();
            headStyleObserver?.disconnect();
            rootAttrObserver = null;
            headStyleObserver = null;
        },
    };
}
