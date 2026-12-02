/**
 * Keeps the browser tab favicon polarity aligned with the OS/browser chrome
 * (`prefers-color-scheme`) by switching the `<link class="js-site-favicon">`
 * SVG and PNG assets on initial load and live system theme changes.
 */

/**
 * Updates the site favicon `<link>` hrefs to match the requested color scheme.
 * @param {Document | { querySelector?: (selector: string) => any } | null | undefined} doc
 * @param {boolean} isDark
 */
export function syncSiteFavicon(doc, isDark) {
    if (!doc || typeof doc.querySelector !== 'function') {
        return;
    }
    const svg = doc.querySelector('link.js-site-favicon[type="image/svg+xml"]');
    const png = doc.querySelector('link.js-site-favicon[type="image/png"]');
    if (svg) {
        svg.setAttribute('href', isDark ? 'favicon-dark.svg' : 'favicon.svg');
    }
    if (png) {
        png.setAttribute('href', isDark ? 'favicon-dark.png' : 'favicon.png');
    }
}

/**
 * Synchronizes the site favicon immediately and subscribes to live
 * `prefers-color-scheme: dark` transitions. Returns an idempotent disposer.
 * @param {{
 *   doc?: Document | { querySelector?: (selector: string) => any },
 *   win?: Window | { matchMedia?: (query: string) => any },
 * }} [options]
 * @returns {() => void}
 */
export function bindSiteFaviconThemeSync({
    doc = globalThis.document,
    win = globalThis.window,
} = {}) {
    if (!doc || !win || typeof win.matchMedia !== 'function') {
        return () => {};
    }

    const mediaQuery = win.matchMedia('(prefers-color-scheme: dark)');
    syncSiteFavicon(doc, Boolean(mediaQuery.matches));

    const onChange = (event) => syncSiteFavicon(doc, Boolean(event.matches));
    mediaQuery.addEventListener('change', onChange);

    let disposed = false;
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        mediaQuery.removeEventListener('change', onChange);
    };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    bindSiteFaviconThemeSync();
}
