// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Unified Update Center (.lw-dialog) modals and startup/settings controller.
// Builds every DOM node through h() and textContent without HTML string parsing.

import { copyText, formatTime, h } from './lens-shared/util.js';
import { button, iconButton, selectInput, sharedIcon } from './lens-shared/ui.js';
import { fitToViewport } from './lens-shared/viewport.js';
import { ensureWhatsNewStyles, renderChangelogMarkdown, resolveWhatsNewTheme } from './whats-new.js';
import { formatCompactVersion } from './util/version-display.js';

const UPDATE_CENTER_CSS_ID = 'lw-update-center-css';
const VALID_RINGS = new Set(['release', 'prerelease', 'dev']);
const FOCUSABLE_SELECTOR = 'button:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), a[href]:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"]):not([disabled])';
const ACTIONABLE_STATUSES = new Set(['update_available', 'can_switch_target', 'revision_unknown']);

const defaultDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTranslator(translateFn) {
    const fn = typeof translateFn === 'function'
        ? translateFn
        : (key) => globalThis.Luker?.getContext?.()?.translate?.(key) ?? String(key ?? '');
    return (key, ...values) => String(fn(key) ?? key).replace(/\$\{(\d+)\}/g, (_, idx) => String(values[Number(idx)] ?? ''));
}

function normalizeRing(value) {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toLowerCase();
    return VALID_RINGS.has(normalized) ? normalized : null;
}

function isLoopbackHostname(hostname) {
    const normalized = String(hostname || '').trim().toLowerCase();
    return normalized === '127.0.0.1'
        || normalized === 'localhost'
        || normalized === '::1'
        || normalized === '[::1]';
}

function resolveSafeHttpUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return null;
        }
        return parsed.href;
    } catch {
        return null;
    }
}

function parseAndroidSupportedAbis(bridge) {
    if (!bridge || typeof bridge.getSupportedAbis !== 'function') {
        return [];
    }
    try {
        const raw = bridge.getSupportedAbis();
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!Array.isArray(parsed)) {
            return [];
        }
        return parsed.map((abi) => String(abi || '').trim()).filter(Boolean);
    } catch (error) {
        console.warn('[update-center] Failed to parse Android ABIs:', error);
        return [];
    }
}

function formatDisplayDate(rawDate) {
    if (!rawDate) return '';
    const str = String(rawDate).trim();
    const isoPrefix = str.match(/^(\d{4}-\d{2}-\d{2})/);
    if (isoPrefix) {
        return isoPrefix[1];
    }
    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) {
        return '';
    }
    const pad = (n) => String(n).padStart(2, '0');
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

function formatMegabytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num < 0) return '0.0 MB';
    return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAssetSize(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num < 1024 * 1024) {
        return `${Math.max(1, Math.round(num / 1024))} KB`;
    }
    return formatMegabytes(num);
}

function formatVersionLabel(version, tagName = null) {
    const rawTag = String(tagName || '').trim();
    if (rawTag) {
        return rawTag.startsWith('v') ? rawTag : `v${rawTag}`;
    }
    const compact = formatCompactVersion(version);
    if (!compact || compact === 'UNKNOWN') return compact;
    return compact.startsWith('v') ? compact : `v${compact}`;
}

function getRingLabel(ring, tr) {
    switch (ring) {
        case 'release':
            return tr('Release');
        case 'prerelease':
            return tr('Pre-release');
        case 'dev':
            return tr('Dev');
        default:
            return String(ring || '');
    }
}

function shouldBridgeExternalLinks(win) {
    return Boolean(
        (win?.LukerIOS && typeof win.LukerIOS.openExternalUrl === 'function')
        || (win?.LukerHarmony && typeof win.LukerHarmony.openExternalUrl === 'function'),
    );
}

function createSafeLink(href, label, className, win) {
    const safeUrl = resolveSafeHttpUrl(href);
    if (!safeUrl) return null;
    return h('a', {
        class: className,
        href: safeUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: label,
        onClick: (event) => {
            if (shouldBridgeExternalLinks(win)) {
                event.preventDefault();
                openExternalUpdateUrl(safeUrl, win);
            }
        },
    });
}

async function copyTextWithWindow(text, win) {
    const str = String(text ?? '');
    try {
        if (win?.navigator?.clipboard && typeof win.navigator.clipboard.writeText === 'function') {
            await win.navigator.clipboard.writeText(str);
            return true;
        }
    } catch {
        // Fall through to shared clipboard helper.
    }
    return await copyText(str);
}

function createDialogLifecycle({
    doc,
    host,
    backdrop,
    panel,
    styleLinks,
    canDismiss = () => true,
    onCleanup = null,
}) {
    const returnFocus = doc.activeElement;
    let settled = false;
    let viewportFit = null;
    const pendingStyleCleanups = [];

    const cleanup = () => {
        if (settled) return false;
        settled = true;
        for (const fn of pendingStyleCleanups) fn();
        pendingStyleCleanups.length = 0;
        viewportFit?.destroy();
        viewportFit = null;
        doc.removeEventListener('keydown', onDocumentKeydown, true);
        onCleanup?.();
        backdrop.remove();
        if (returnFocus?.isConnected && typeof returnFocus.focus === 'function') {
            returnFocus.focus({ preventScroll: true });
        }
        return true;
    };

    const onDocumentKeydown = (event) => {
        if (event.key === 'Escape') {
            if (!canDismiss()) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            onEscape?.();
            return;
        }
        if (event.key === 'Tab') {
            const focusables = Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR));
            if (focusables.length === 0) {
                event.preventDefault();
                panel.focus({ preventScroll: true });
                return;
            }
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = doc.activeElement;
            if (event.shiftKey) {
                if (active === first || !panel.contains(active) || active === panel) {
                    event.preventDefault();
                    event.stopPropagation();
                    /** @type {HTMLElement} */ (last).focus({ preventScroll: true });
                }
            } else if (active === last || !panel.contains(active) || active === panel) {
                event.preventDefault();
                event.stopPropagation();
                /** @type {HTMLElement} */ (first).focus({ preventScroll: true });
            }
        }
    };

    let onEscape = null;

    backdrop.addEventListener('mousedown', (event) => {
        if (event.target === backdrop && canDismiss()) {
            onEscape?.();
        }
    });

    const mount = (escapeHandler) => {
        onEscape = escapeHandler;
        doc.addEventListener('keydown', onDocumentKeydown, true);
        host.appendChild(backdrop);
        if (host === doc.body) {
            backdrop.style.position = 'fixed';
            viewportFit = fitToViewport(backdrop, { resetAnimation: false });
            for (const link of styleLinks) {
                if (!link.sheet) {
                    const onLoad = () => viewportFit?.refresh();
                    link.addEventListener('load', onLoad, { once: true });
                    pendingStyleCleanups.push(() => link.removeEventListener('load', onLoad));
                }
            }
        }
        globalThis.requestAnimationFrame?.(() => {
            if (!settled && !panel.contains(doc.activeElement)) {
                panel.focus({ preventScroll: true });
            }
        });
    };

    return {
        mount,
        cleanup,
        isSettled: () => settled,
    };
}

/**
 * Lazy-loads lens-shared tokens, whats-new markdown styles, and update-center modal styles once per document.
 * @param {Document} [doc]
 */
export function ensureUpdateCenterStyles(doc = globalThis.document) {
    const links = ensureWhatsNewStyles(doc);
    if (!doc?.head) return links;
    let ucLink = doc.getElementById(UPDATE_CENTER_CSS_ID) || doc.querySelector('link[href*="css/update-center.css"]');
    if (!ucLink) {
        ucLink = doc.createElement('link');
        ucLink.id = UPDATE_CENTER_CSS_ID;
        ucLink.rel = 'stylesheet';
        ucLink.href = new URL('../css/update-center.css', import.meta.url).href;
        doc.head.appendChild(ucLink);
    }
    links.push(ucLink);
    return links;
}

/**
 * Detects the active runtime shell and whether the UI is backed by a local server.
 * @param {Window | any} [win]
 * @returns {{
 *   shell: 'web' | 'desktop' | 'android' | 'ios' | 'harmony',
 *   isLocalBackend: boolean,
 *   desktop?: { platform: string, arch: string, flavour: string },
 *   android?: { abis: string[] },
 * }}
 */
export function detectUpdateClient(win = globalThis.window) {
    const desktopBridge = win?.LukerDesktop;
    if (desktopBridge && typeof desktopBridge === 'object') {
        return {
            shell: 'desktop',
            isLocalBackend: true,
            desktop: {
                platform: String(desktopBridge.platform || '').trim(),
                arch: String(desktopBridge.arch || '').trim(),
                flavour: String(desktopBridge.installFlavour || '').trim(),
            },
        };
    }

    const hostname = win?.location?.hostname;
    const isLocalBackend = isLoopbackHostname(hostname);

    const androidBridge = win?.LukerAndroid;
    if (androidBridge && typeof androidBridge === 'object') {
        return {
            shell: 'android',
            isLocalBackend,
            android: {
                abis: parseAndroidSupportedAbis(androidBridge),
            },
        };
    }

    const iosBridge = win?.LukerIOS;
    if (iosBridge && typeof iosBridge === 'object') {
        return {
            shell: 'ios',
            isLocalBackend,
        };
    }

    const harmonyBridge = win?.LukerHarmony;
    if (harmonyBridge && typeof harmonyBridge === 'object') {
        return {
            shell: 'harmony',
            isLocalBackend,
        };
    }

    return {
        shell: 'web',
        isLocalBackend,
    };
}

/**
 * Validates an external update URL (`http:`/`https:` only) and opens it via the active shell bridge.
 * @param {string} url
 * @param {Window | any} [win]
 * @returns {boolean}
 */
export function openExternalUpdateUrl(url, win = globalThis.window) {
    const safeUrl = resolveSafeHttpUrl(url);
    if (!safeUrl) {
        return false;
    }

    if (win?.LukerIOS && typeof win.LukerIOS.openExternalUrl === 'function') {
        try {
            const pending = win.LukerIOS.openExternalUrl(safeUrl);
            if (pending && typeof pending.catch === 'function') {
                pending.catch((error) => {
                    console.error('[update-center] LukerIOS.openExternalUrl failed:', error);
                });
            }
            return true;
        } catch (error) {
            console.error('[update-center] LukerIOS.openExternalUrl failed:', error);
            return false;
        }
    }

    if (win?.LukerHarmony && typeof win.LukerHarmony.openExternalUrl === 'function') {
        try {
            win.LukerHarmony.openExternalUrl(safeUrl);
            return true;
        } catch (error) {
            console.error('[update-center] LukerHarmony.openExternalUrl failed:', error);
            return false;
        }
    }

    if (typeof win?.open === 'function') {
        try {
            win.open(safeUrl, '_blank', 'noopener,noreferrer');
            return true;
        } catch (error) {
            console.error('[update-center] window.open failed:', error);
            return false;
        }
    }

    return false;
}

/**
 * Displays Modal 1 (Update Channel Onboarding) with Pre-release selected by default.
 * @param {{
 *   initialRing?: 'release' | 'prerelease' | 'dev',
 *   onConfirm?: (ring: 'release' | 'prerelease' | 'dev') => Promise<void> | void,
 *   host?: HTMLElement,
 *   translate?: (key: string) => string,
 *   win?: Window | any,
 * }} [options]
 * @returns {Promise<'confirmed' | 'dismissed'>}
 */
export function showRingOnboardingModal({
    initialRing = 'prerelease',
    onConfirm = null,
    host = null,
    translate = null,
    win = globalThis.window,
} = {}) {
    const targetHost = host || win?.document?.body || document.body;
    const doc = targetHost?.ownerDocument || document;
    const styleLinks = ensureUpdateCenterStyles(doc);
    const tr = makeTranslator(translate);

    const options = [
        {
            value: 'release',
            title: tr('Release'),
            description: tr('Receive stable releases only.'),
            recommended: false,
        },
        {
            value: 'prerelease',
            title: tr('Pre-release'),
            description: tr('Includes RC and Beta pre-releases for early access to new features.'),
            recommended: true,
        },
        {
            value: 'dev',
            title: tr('Dev'),
            description: tr('Tracks the latest development commits. Node and Docker update directly, while client apps open the build page for manual download.'),
            recommended: false,
        },
    ];

    let selectedRing = normalizeRing(initialRing) || 'prerelease';
    let busy = false;

    const titleText = tr('Choose Update Channel');
    const errorSlot = h('div', { class: 'uc-onboarding-error' });
    const cardButtons = [];

    const updateSelection = (nextRing, focusCard = false) => {
        selectedRing = nextRing;
        for (const card of cardButtons) {
            const isSelected = card.dataset.ring === selectedRing;
            card.setAttribute('aria-checked', String(isSelected));
            card.tabIndex = isSelected ? 0 : -1;
            if (focusCard && isSelected) {
                card.focus({ preventScroll: true });
            }
        }
    };

    const radioGroup = h('div', {
        class: 'uc-radio-group',
        role: 'radiogroup',
        'aria-label': titleText,
    }, options.map((opt) => {
        const isSelected = opt.value === selectedRing;
        const card = h('button', {
            type: 'button',
            class: 'uc-ring-card',
            role: 'radio',
            'aria-checked': String(isSelected),
            tabIndex: isSelected ? 0 : -1,
            dataset: { ring: opt.value },
            onClick: () => {
                if (busy) return;
                updateSelection(opt.value, false);
            },
            onKeydown: (event) => {
                if (busy) return;
                const currentIdx = options.findIndex((item) => item.value === opt.value);
                let nextIdx = -1;
                if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
                    nextIdx = (currentIdx + 1) % options.length;
                } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
                    nextIdx = (currentIdx - 1 + options.length) % options.length;
                } else if (event.key === 'Home') {
                    nextIdx = 0;
                } else if (event.key === 'End') {
                    nextIdx = options.length - 1;
                }
                if (nextIdx !== -1) {
                    event.preventDefault();
                    updateSelection(options[nextIdx].value, true);
                }
            },
        },
        h('div', { class: 'uc-ring-card-head' },
            h('span', { class: 'uc-ring-card-dot', 'aria-hidden': 'true' }),
            h('span', { class: 'uc-ring-card-title', text: opt.title }),
            opt.recommended ? h('span', { class: 'lw-pilltag is-ok', text: tr('Recommended') }) : null),
        h('p', { class: 'uc-ring-card-desc', text: opt.description }));
        cardButtons.push(card);
        return card;
    }));

    return new Promise((resolve) => {
        const setBusy = (nextBusy) => {
            busy = nextBusy;
            closeBtn.disabled = nextBusy;
            laterBtn.disabled = nextBusy;
            confirmBtn.disabled = nextBusy;
            for (const card of cardButtons) {
                card.disabled = nextBusy;
            }
        };

        const dismiss = () => {
            if (busy) return;
            if (lifecycle.cleanup()) {
                resolve('dismissed');
            }
        };

        const confirm = async () => {
            if (busy || lifecycle.isSettled()) return;
            while (errorSlot.firstChild) errorSlot.removeChild(errorSlot.firstChild);
            setBusy(true);
            try {
                await onConfirm?.(selectedRing);
                if (lifecycle.cleanup()) {
                    resolve('confirmed');
                }
            } catch (error) {
                setBusy(false);
                errorSlot.appendChild(h('div', { class: 'uc-callout is-danger' },
                    h('span', { class: 'uc-callout-icon', 'aria-hidden': 'true' }, sharedIcon('alert', { size: 16 })),
                    h('div', { class: 'uc-callout-content' },
                        h('div', { class: 'uc-callout-title', text: tr('Failed to save update channel.') }),
                        h('div', { class: 'uc-callout-msg', text: String(error?.message || error || tr('Unknown error')) }))));
            }
        };

        const closeBtn = iconButton('x', tr('Close'), dismiss);
        const laterBtn = button(tr('Decide later'), dismiss, { ghost: true });
        const confirmBtn = button(tr('Confirm and check for updates'), () => { void confirm(); }, { primary: true });

        const panel = h('div', {
            class: 'lw-dialog uc-dialog uc-onboarding-dialog',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': titleText,
            tabIndex: -1,
        },
        h('header', { class: 'lw-dialog-head uc-head' },
            h('span', { class: 'uc-head-badge', 'aria-hidden': 'true' }, sharedIcon('arrowUp', { size: 15 })),
            h('div', { class: 'uc-head-main' },
                h('h3', { class: 'lw-dialog-title uc-title', text: titleText })),
            closeBtn),
        h('div', { class: 'lw-dialog-body uc-body' },
            h('p', {
                class: 'uc-onboarding-intro',
                text: tr('Select the channel used to check and install Luker updates.'),
            }),
            radioGroup,
            errorSlot),
        h('footer', { class: 'lw-dialog-foot uc-foot' },
            h('div', { class: 'uc-foot-actions' }, laterBtn, confirmBtn)));

        const backdrop = h('div', {
            class: 'lw-dialog-backdrop lw-surface uc-backdrop uc-onboarding-backdrop',
            dataset: { theme: resolveWhatsNewTheme() },
        }, panel);

        const lifecycle = createDialogLifecycle({
            doc,
            host: targetHost,
            backdrop,
            panel,
            styleLinks,
            canDismiss: () => !busy,
        });
        lifecycle.mount(dismiss);
    });
}

function getDeploymentLabel(result, client, tr) {
    const localShell = client.shell !== 'web' && client.isLocalBackend !== false ? client.shell : null;
    const isRemoteApp = client.shell !== 'web' && client.isLocalBackend === false;
    let baseLabel;

    if (localShell === 'desktop') baseLabel = tr('Desktop');
    else if (localShell === 'android') baseLabel = tr('Android');
    else if (localShell === 'ios') baseLabel = tr('iOS');
    else if (localShell === 'harmony') baseLabel = tr('HarmonyOS');
    else if (result?.current?.deploymentKind === 'git') baseLabel = tr('Node.js · Git');
    else if (result?.current?.deploymentKind === 'npm') baseLabel = tr('Node.js · npm');
    else if (result?.current?.deploymentKind === 'docker') baseLabel = tr('Docker');
    else baseLabel = tr('Packaged');

    return isRemoteApp ? `${tr('Remote')} · ${baseLabel}` : baseLabel;
}

function formatCurrentIdentity(current) {
    if (!current) return '';
    const parts = [];
    const versionText = formatVersionLabel(current.version);
    if (versionText) parts.push(versionText);
    if (current.branch === 'HEAD' && current.tag) {
        if (current.tag !== versionText) {
            parts.push(current.tag);
        }
    } else if (current.branch && current.branch !== 'HEAD') {
        parts.push(current.branch);
    }
    if (current.revision) {
        parts.push(current.revision);
    }
    return parts.join(' · ');
}

function buildTransitionPill(result) {
    if (!result?.current) return '';
    const ring = result.ring;
    const current = result.current;
    const target = result.target;
    const isDevBranchMode = ring === 'dev' && current.deploymentKind !== 'npm';

    if (isDevBranchMode) {
        const curRev = current.revision || formatCompactVersion(current.version);
        const targetRev = target?.revision || '';
        if (curRev && targetRev && ACTIONABLE_STATUSES.has(result.status) && curRev !== targetRev) {
            return `${curRev} → ${targetRev}`;
        }
        return curRev || targetRev || '';
    }

    const curVer = current.tag
        ? formatVersionLabel(current.version, current.tag)
        : formatVersionLabel(current.version);
    const targetVer = target ? formatVersionLabel(target.version, target.tagName) : '';
    if (curVer && targetVer && ACTIONABLE_STATUSES.has(result.status)) {
        return `${curVer} → ${targetVer}`;
    }
    return curVer || targetVer || '';
}

function getHeaderDescriptor(modalState, result, executionOutcome, tr) {
    switch (modalState) {
        case 'checking':
            return { title: tr('Checking for Updates'), icon: 'refresh', tone: 'info' };
        case 'update_available':
            return { title: tr('Update Available'), icon: 'arrowUp', tone: '' };
        case 'can_switch_target':
            return { title: tr('Switch Version'), icon: 'refresh', tone: 'warn' };
        case 'up_to_date':
            return { title: tr('Up to Date'), icon: 'check', tone: '' };
        case 'revision_unknown':
            return { title: tr('Development Build Status'), icon: 'info', tone: 'info' };
        case 'error':
            return { title: tr('Update Check Failed'), icon: 'alert', tone: 'danger' };
        case 'running':
            return { title: tr('Updating Luker'), icon: 'download', tone: 'info' };
        case 'completed':
            if (executionOutcome?.failed) {
                return { title: tr('Update Failed'), icon: 'alert', tone: 'danger' };
            }
            return { title: tr('Update Complete'), icon: 'check', tone: '' };
        default:
            return { title: tr('Update Check Failed'), icon: 'alert', tone: 'danger' };
    }
}

function getPrimaryActionMeta(result, tr) {
    const kind = result?.action?.kind || 'none';
    const reason = result?.reason || null;
    const target = result?.target || null;

    switch (kind) {
        case 'self-update-git':
        case 'self-update-npm': {
            if (reason === 'align_to_tag' || reason === 'ahead_of_ring') {
                const targetText = target ? formatVersionLabel(target.version, target.tagName) : '';
                return {
                    label: targetText ? tr('Switch to ${0}', targetText) : tr('Switch Version'),
                    icon: 'refresh',
                };
            }
            if (reason === 'reattach_branch') {
                return { label: tr('Switch to Dev Branch'), icon: 'refresh' };
            }
            return { label: tr('Update Now'), icon: 'arrowUp' };
        }
        case 'desktop-install':
            return { label: tr('Download and Install'), icon: 'download' };
        case 'android-install':
            return { label: tr('Download APK'), icon: 'download' };
        case 'external-release':
            return { label: tr('Open Release Page'), icon: 'externalLink' };
        case 'external-actions':
            return { label: tr('Open GitHub Actions'), icon: 'externalLink' };
        case 'external-repo':
            return { label: tr('View Repository Commits'), icon: 'externalLink' };
        case 'docker-instructions':
            return { label: tr('Copy Pull Command'), icon: 'copy' };
        default:
            return null;
    }
}

function getFooterLinkMeta(result, tr) {
    if (!result) return null;
    const action = result.action || {};
    const target = result.target || {};
    const ring = result.ring;

    if (action.kind === 'external-actions' || action.workflowUrl) {
        return { url: action.workflowUrl || action.url, label: tr('View build page') };
    }
    if (ring === 'dev' && target.compareUrl) {
        return { url: target.compareUrl, label: tr('View commit diff') };
    }
    if (ring === 'dev' && (target.htmlUrl || action.url)) {
        return { url: target.htmlUrl || action.url, label: tr('View commits') };
    }
    if (target.htmlUrl || action.url) {
        return { url: target.htmlUrl || action.url, label: tr('View release page') };
    }
    return null;
}

function buildCallout(tone, iconName, title, message, actions = null) {
    return h('div', { class: `uc-callout is-${tone}` },
        h('span', { class: 'uc-callout-icon', 'aria-hidden': 'true' }, sharedIcon(iconName, { size: 16 })),
        h('div', { class: 'uc-callout-content' },
            title ? h('div', { class: 'uc-callout-title', text: title }) : null,
            message ? h('div', { class: 'uc-callout-msg', text: message }) : null),
        actions ? h('div', { class: 'uc-callout-actions' }, actions) : null);
}

/**
 * Displays Modal 2 (Unified Update Center) supporting inline ring switches,
 * release notes / dev commit lists, and in-place execution progress & logs.
 * @param {{
 *   initialResult?: any,
 *   ring?: 'release' | 'prerelease' | 'dev' | null,
 *   onRingChange?: (ring: 'release' | 'prerelease' | 'dev') => Promise<any>,
 *   onRetryCheck?: (ring: 'release' | 'prerelease' | 'dev') => Promise<any>,
 *   getCurrentRing?: () => ('release' | 'prerelease' | 'dev' | null),
 *   onRunAction?: (result: any, helpers?: any) => Promise<any>,
 *   fetchUpdateStatus?: (params: { sinceId: number, limit: number }) => Promise<any>,
 *   host?: HTMLElement,
 *   translate?: (key: string) => string,
 *   win?: Window | any,
 *   delayImpl?: (ms: number) => Promise<void>,
 *   pollIntervalMs?: number,
 * }} [options]
 * @returns {Promise<void>}
 */
export function showUpdateCenterModal({
    initialResult = null,
    ring = null,
    onRingChange = null,
    onRetryCheck = null,
    getCurrentRing = null,
    onRunAction = null,
    fetchUpdateStatus = null,
    host = null,
    translate = null,
    win = globalThis.window,
    delayImpl = defaultDelay,
    pollIntervalMs = 1000,
} = {}) {
    const targetHost = host || win?.document?.body || document.body;
    const doc = targetHost?.ownerDocument || document;
    const styleLinks = ensureUpdateCenterStyles(doc);
    const tr = makeTranslator(translate);
    const client = detectUpdateClient(win);

    let activeRing = normalizeRing(ring ?? initialResult?.ring) || 'prerelease';
    let confirmedRing = activeRing;
    let currentResult = initialResult || null;
    let modalState = currentResult ? (currentResult.status || 'error') : 'checking';
    let checkSeq = 0;
    let runSeq = 0;
    let executionOutcome = null;
    let progressCleanup = null;
    let lastFailedRingChange = null;
    let logEntries = [];
    let dockerCopied = false;

    const headBadge = h('span', { class: 'uc-head-badge', 'aria-hidden': 'true' });
    const titleEl = h('h3', { class: 'lw-dialog-title uc-title' });
    const pillsEl = h('div', { class: 'uc-meta-pills' });
    const envStripEl = h('div', { class: 'uc-env-strip' });
    const bodyEl = h('div', { class: 'lw-dialog-body uc-body' });
    const footLinksEl = h('div', { class: 'uc-foot-links' });
    const footActionsEl = h('div', { class: 'uc-foot-actions' });

    bodyEl.addEventListener('click', (event) => {
        if (!shouldBridgeExternalLinks(win)) return;
        const targetEl = event.target instanceof Element ? event.target.closest('a.lw-link[href]') : null;
        if (!targetEl) return;
        const href = targetEl.getAttribute('href');
        if (href && resolveSafeHttpUrl(href)) {
            event.preventDefault();
            openExternalUpdateUrl(href, win);
        }
    });

    const clearProgressBridge = () => {
        if (progressCleanup) {
            progressCleanup();
            progressCleanup = null;
        }
    };

    const runCheckWithToken = async (targetRing, runner, { allowNullFallback = true } = {}) => {
        const mySeq = ++checkSeq;
        const previousResult = currentResult;
        const previousModalState = modalState;
        const previousExecutionOutcome = executionOutcome;
        const previousDockerCopied = dockerCopied;
        modalState = 'checking';
        executionOutcome = null;
        dockerCopied = false;
        render();

        try {
            const nextResult = await runner();
            if (lifecycle.isSettled() || mySeq !== checkSeq) {
                return;
            }
            if (nextResult == null) {
                lastFailedRingChange = null;
                const syncedRing = normalizeRing(getCurrentRing?.()) || confirmedRing;
                activeRing = syncedRing;
                confirmedRing = syncedRing;
                if (previousResult) {
                    currentResult = previousResult;
                    modalState = previousModalState === 'checking'
                        ? (previousResult.status || 'error')
                        : previousModalState;
                    executionOutcome = previousExecutionOutcome;
                    dockerCopied = previousDockerCopied;
                    render();
                    return;
                }
                if (previousModalState === 'checking' && allowNullFallback && typeof onRetryCheck === 'function') {
                    void runCheckWithToken(syncedRing, () => onRetryCheck(syncedRing), { allowNullFallback: false });
                    return;
                }
                modalState = previousModalState;
                render();
                return;
            }
            lastFailedRingChange = null;
            currentResult = nextResult;
            const resolvedRing = normalizeRing(nextResult?.ring) || normalizeRing(targetRing);
            if (resolvedRing) {
                activeRing = resolvedRing;
                confirmedRing = resolvedRing;
            }
            modalState = nextResult.status || 'up_to_date';
            render();
        } catch (error) {
            if (lifecycle.isSettled() || mySeq !== checkSeq) {
                return;
            }
            const fallbackRing = normalizeRing(getCurrentRing?.()) || confirmedRing;
            activeRing = fallbackRing;
            confirmedRing = fallbackRing;
            currentResult = {
                ringConfigured: true,
                ring: targetRing,
                updateCheckFailed: true,
                updateCheckError: String(error?.message || error || tr('Unknown error')),
                isLatest: true,
                autoPromptSuppressed: true,
                status: 'error',
                reason: null,
                current: currentResult?.current || null,
                target: null,
                action: { kind: 'none' },
            };
            modalState = 'error';
            render();
        }
    };

    const triggerRingChange = (nextRing) => {
        const normalized = normalizeRing(nextRing);
        if (!normalized || modalState === 'running') return;
        activeRing = normalized;
        lastFailedRingChange = normalized;
        const fn = typeof onRingChange === 'function'
            ? () => onRingChange(normalized)
            : () => onRetryCheck?.(normalized);
        void runCheckWithToken(normalized, fn);
    };

    const triggerRetryCheck = () => {
        if (modalState === 'running') return;
        const ringForCheck = activeRing;
        if (lastFailedRingChange && typeof onRingChange === 'function') {
            void runCheckWithToken(lastFailedRingChange, () => onRingChange(lastFailedRingChange));
            return;
        }
        if (typeof onRetryCheck === 'function') {
            void runCheckWithToken(ringForCheck, () => onRetryCheck(ringForCheck));
        }
    };

    const ringSelect = selectInput([
        { value: 'release', label: tr('Release') },
        { value: 'prerelease', label: tr('Pre-release') },
        { value: 'dev', label: tr('Dev') },
    ], activeRing, triggerRingChange, {
        ariaLabel: tr('Update Channel'),
        className: 'uc-ring-select',
    });

    let closeModal = () => {};
    const closeBtn = iconButton('x', tr('Close'), () => { void closeModal(); });

    const panel = h('div', {
        class: 'lw-dialog uc-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        tabIndex: -1,
    },
    h('header', { class: 'lw-dialog-head uc-head' },
        headBadge,
        h('div', { class: 'uc-head-main' }, titleEl, pillsEl),
        h('div', { class: 'uc-head-controls' }, ringSelect, closeBtn)),
    envStripEl,
    bodyEl,
    h('footer', { class: 'lw-dialog-foot uc-foot' }, footLinksEl, footActionsEl));

    const backdrop = h('div', {
        class: 'lw-dialog-backdrop lw-surface uc-backdrop',
        dataset: { theme: resolveWhatsNewTheme() },
    }, panel);

    const lifecycle = createDialogLifecycle({
        doc,
        host: targetHost,
        backdrop,
        panel,
        styleLinks,
        canDismiss: () => modalState !== 'running',
        onCleanup: clearProgressBridge,
    });

    const renderHeader = () => {
        const desc = getHeaderDescriptor(modalState, currentResult, executionOutcome, tr);
        headBadge.className = `uc-head-badge${desc.tone ? ` is-${desc.tone}` : ''}`;
        while (headBadge.firstChild) headBadge.removeChild(headBadge.firstChild);
        headBadge.appendChild(sharedIcon(desc.icon, { size: 15 }));
        titleEl.textContent = desc.title;
        panel.setAttribute('aria-label', desc.title);

        while (pillsEl.firstChild) pillsEl.removeChild(pillsEl.firstChild);
        const rangeText = buildTransitionPill(currentResult);
        if (rangeText) {
            pillsEl.appendChild(h('span', { class: 'lw-pilltag uc-range-pill', text: rangeText }));
        }

        ringSelect.value = activeRing;
        ringSelect.disabled = modalState === 'running';
        closeBtn.disabled = modalState === 'running';
    };

    const renderEnvStrip = () => {
        while (envStripEl.firstChild) envStripEl.removeChild(envStripEl.firstChild);
        if (!currentResult?.current) {
            envStripEl.hidden = true;
            return;
        }
        envStripEl.hidden = false;
        envStripEl.appendChild(h('span', { class: 'uc-env-shell', text: getDeploymentLabel(currentResult, client, tr) }));
        const identity = formatCurrentIdentity(currentResult.current);
        if (identity) {
            envStripEl.appendChild(h('span', { class: 'uc-env-identity', text: identity }));
        }
    };

    const renderActionableDetails = () => {
        const result = currentResult;
        const ringValue = result.ring;
        const reason = result.reason;
        const target = result.target || {};
        const action = result.action || { kind: 'none' };

        if (result.current?.gitBlockedReason) {
            bodyEl.appendChild(buildCallout(
                'warn',
                'info',
                tr('Automatic git update is unavailable'),
                result.current.gitBlockedReason,
            ));
        }

        if (reason === 'align_to_tag') {
            bodyEl.appendChild(buildCallout(
                'info',
                'info',
                null,
                tr('This repository is on unreleased commits past the target tag. You can switch directly to the exact release tag.'),
            ));
        } else if (reason === 'ahead_of_ring') {
            bodyEl.appendChild(buildCallout(
                'info',
                'info',
                null,
                tr('The installed version is newer than the latest release on this channel. You can switch back to it below.'),
            ));
        } else if (reason === 'reattach_branch') {
            bodyEl.appendChild(buildCallout(
                'info',
                'info',
                null,
                tr('This repository is detached at a tag matching the latest development commit. You can re-attach to the development branch.'),
            ));
        } else if (reason === 'missing_build_metadata') {
            bodyEl.appendChild(buildCallout(
                'info',
                'info',
                null,
                tr('This build does not include commit tracking metadata. Recent development commits are shown below.'),
            ));
        }

        if (ringValue === 'dev') {
            const behindCount = Number(target.commitsBehind);
            const behindBadge = Number.isFinite(behindCount) && behindCount > 0
                ? h('span', {
                    class: 'lw-pilltag is-warn',
                    text: behindCount === 1 ? tr('1 commit behind') : tr('${0} commits behind', behindCount),
                })
                : null;
            const commits = Array.isArray(target.commits) ? target.commits : [];
            const commitsBody = commits.length > 0
                ? h('ul', { class: 'uc-commit-list' }, commits.map((commit) => {
                    const shaText = String(commit?.sha || '').trim() || '-------';
                    const shaEl = createSafeLink(commit?.url, shaText, 'uc-commit-sha', win)
                        || h('span', { class: 'uc-commit-sha', text: shaText });
                    const dateText = formatDisplayDate(commit?.date);
                    return h('li', { class: 'uc-commit-item' },
                        shaEl,
                        h('span', { class: 'uc-commit-msg', text: String(commit?.message || '') }),
                        dateText ? h('span', { class: 'uc-commit-date', text: dateText }) : null);
                }))
                : h('p', { class: 'uc-empty-note', text: tr('No commit details are available for this build.') });

            bodyEl.appendChild(h('section', { class: 'uc-commits-card' },
                h('div', { class: 'uc-commits-head' },
                    h('span', { class: 'uc-commits-title', text: tr('Recent Commits') }),
                    behindBadge),
                commitsBody));
        } else {
            const tagLabel = formatVersionLabel(target.version, target.tagName);
            const dateLabel = formatDisplayDate(target.publishedAt);
            const notesContent = target.releaseNotes && String(target.releaseNotes).trim()
                ? renderChangelogMarkdown(target.releaseNotes)
                : h('p', { class: 'uc-empty-note', text: tr('No release notes were published for this version.') });

            bodyEl.appendChild(h('section', { class: 'uc-release-card' },
                h('div', { class: 'uc-release-head' },
                    h('span', { class: 'uc-release-tag', text: tagLabel || getRingLabel(ringValue, tr) }),
                    dateLabel ? h('span', { class: 'uc-release-date', text: dateLabel }) : null),
                notesContent));
        }

        if ((action.kind === 'desktop-install' || action.kind === 'android-install') && action.asset?.name) {
            const sizeText = formatAssetSize(action.asset.size);
            bodyEl.appendChild(h('div', { class: 'uc-asset-row' },
                sharedIcon('download', { size: 14 }),
                h('span', { class: 'uc-asset-name', text: action.asset.name }),
                sizeText ? h('span', { class: 'uc-asset-size', text: sizeText }) : null));
        }

        if (action.kind === 'docker-instructions') {
            const commands = Array.isArray(action.dockerCommands) && action.dockerCommands.length > 0
                ? action.dockerCommands
                : [`docker pull ${action.dockerImage || 'ghcr.io/funnycups/luker:latest'}`];
            const cmdText = commands.join('\n');
            bodyEl.appendChild(h('section', { class: 'uc-docker-card' },
                h('div', { class: 'uc-docker-head' },
                    h('span', { class: 'uc-docker-title' },
                        sharedIcon('terminal', { size: 15 }),
                        h('span', { text: tr('Docker Update Command') })),
                    button(dockerCopied ? tr('Copied!') : tr('Copy'), () => { void handleDockerCopy(cmdText); }, {
                        iconName: dockerCopied ? 'check' : 'copy',
                        small: true,
                    })),
                h('pre', { class: 'uc-code-block' }, h('code', { text: cmdText })),
                h('p', {
                    class: 'uc-note',
                    text: tr('Pull the updated image and recreate your container to apply the update.'),
                })));
        } else if (action.kind === 'external-actions') {
            bodyEl.appendChild(buildCallout(
                'info',
                'info',
                null,
                tr('Development builds are produced by GitHub Actions and require signing into GitHub to download.'),
            ));
        } else if (action.kind === 'external-repo') {
            const isHarmonyDev = client.shell === 'harmony' && client.isLocalBackend !== false && ringValue === 'dev';
            if (isHarmonyDev) {
                bodyEl.appendChild(buildCallout(
                    'info',
                    'info',
                    null,
                    tr('HarmonyOS development builds must be compiled from source using the latest repository commits.'),
                ));
            } else if (!result.current?.gitBlockedReason) {
                bodyEl.appendChild(buildCallout(
                    'info',
                    'info',
                    null,
                    tr('Inspect the repository commits to update this installation manually.'),
                ));
            }
        }
    };

    const renderRunningOrCompletedBody = () => {
        const outcome = executionOutcome || {};

        if (outcome.mode === 'desktop') {
            const isRunning = modalState === 'running';
            let pct = null;
            if (outcome.total > 0) {
                pct = Math.max(0, Math.min(100, Math.round((outcome.received / outcome.total) * 100))); // cap-ok: CSS percentage width and ARIA progressbar aria-valuemax="100" bound
            } else if (!isRunning) {
                pct = outcome.failed ? 0 : 100;
            }

            let progressText;
            if (outcome.total > 0) {
                progressText = `${pct}% · ${formatMegabytes(outcome.received)} / ${formatMegabytes(outcome.total)}`;
            } else if (outcome.received > 0) {
                progressText = formatMegabytes(outcome.received);
            } else if (isRunning) {
                progressText = tr('Starting download…');
            } else {
                progressText = outcome.failed ? tr('Update Failed') : tr('Update Complete');
            }

            const fillStyle = pct !== null ? { width: `${pct}%` } : null;
            const fillClass = pct !== null ? 'uc-progress-fill' : 'uc-progress-fill is-indeterminate';
            const fileLabel = outcome.fileName || (isRunning ? tr('Downloading installer…') : tr('Desktop'));

            bodyEl.appendChild(h('section', { class: 'uc-progress-card' },
                h('div', { class: 'uc-progress-head' },
                    h('span', { class: 'uc-progress-file', text: fileLabel }),
                    h('span', { class: 'uc-progress-meta', text: progressText })),
                h('div', {
                    class: 'uc-progress-track',
                    role: 'progressbar',
                    'aria-valuemin': '0',
                    'aria-valuemax': '100',
                    'aria-valuenow': pct !== null ? String(pct) : null,
                }, h('div', { class: fillClass, style: fillStyle }))));

            if (modalState === 'completed') {
                if (outcome.failed) {
                    bodyEl.appendChild(buildCallout('danger', 'alert', tr('Update Failed'), outcome.errorMessage));
                } else {
                    bodyEl.appendChild(buildCallout('ok', 'check', null, outcome.successMessage));
                }
            }
            return;
        }

        if (outcome.mode === 'android') {
            if (outcome.assetName) {
                bodyEl.appendChild(h('div', { class: 'uc-asset-row' },
                    sharedIcon('download', { size: 14 }),
                    h('span', { class: 'uc-asset-name', text: outcome.assetName })));
            }
            if (outcome.failed) {
                bodyEl.appendChild(buildCallout('danger', 'alert', tr('Update Failed'), outcome.errorMessage));
            } else {
                bodyEl.appendChild(buildCallout('ok', 'check', null, outcome.successMessage));
            }
            return;
        }

        if (outcome.mode === 'node') {
            const logText = logEntries.map((entry) => entry.formatted).join('\n');
            const viewerEl = h('div', {
                class: 'uc-log-viewer',
                role: 'log',
                'aria-live': 'polite',
            }, logEntries.map((entry) => h('div', {
                class: `uc-log-line${entry.level === 'warn' ? ' is-warn' : entry.level === 'error' ? ' is-error' : ''}`,
            },
            h('span', { class: 'uc-log-time', text: `[${entry.time}]` }),
            entry.message)));

            bodyEl.appendChild(h('section', { class: 'uc-log-panel' },
                h('div', { class: 'uc-log-head' },
                    h('span', { class: 'uc-log-status' },
                        modalState === 'running' ? h('span', { class: 'lw-spinner', 'aria-hidden': 'true' }) : null,
                        h('span', { text: outcome.statusLabel || tr('Update Logs') })),
                    button(outcome.logsCopied ? tr('Copied!') : tr('Copy Logs'), () => {
                        void copyTextWithWindow(logText, win).then((ok) => {
                            if (ok && executionOutcome?.mode === 'node') {
                                executionOutcome.logsCopied = true;
                                render();
                            }
                        });
                    }, {
                        iconName: outcome.logsCopied ? 'check' : 'copy',
                        small: true,
                    })),
                viewerEl));

            viewerEl.scrollTop = viewerEl.scrollHeight;

            if (modalState === 'completed') {
                if (outcome.failed) {
                    bodyEl.appendChild(buildCallout('danger', 'alert', tr('Update Failed'), outcome.errorMessage));
                } else if (outcome.restartRecommended) {
                    bodyEl.appendChild(buildCallout(
                        'warn',
                        'info',
                        null,
                        tr('Update complete. Restart the Luker backend process manually to apply the new version.'),
                    ));
                } else {
                    bodyEl.appendChild(buildCallout('ok', 'check', null, outcome.successMessage));
                }
            }
        }
    };

    const renderBody = () => {
        while (bodyEl.firstChild) bodyEl.removeChild(bodyEl.firstChild);

        if (modalState === 'checking') {
            bodyEl.appendChild(h('div', { class: 'lw-loading' },
                h('span', { class: 'lw-spinner', 'aria-hidden': 'true' }),
                h('span', { text: tr('Checking for updates…') })));
            return;
        }

        if (modalState === 'error') {
            const msg = currentResult?.updateCheckError || tr('Unknown error');
            bodyEl.appendChild(buildCallout(
                'danger',
                'alert',
                tr('Could not check for updates'),
                msg,
                button(tr('Retry'), triggerRetryCheck, { iconName: 'refresh', small: true }),
            ));
            return;
        }

        if (modalState === 'up_to_date') {
            const dateText = formatDisplayDate(currentResult?.target?.publishedAt);
            const metaParts = [tr('Current channel: ${0}', getRingLabel(activeRing, tr))];
            if (dateText) metaParts.push(tr('Published ${0}', dateText));
            bodyEl.appendChild(h('div', { class: 'uc-status-card' },
                h('div', { class: 'uc-status-icon', 'aria-hidden': 'true' }, sharedIcon('check', { size: 20 })),
                h('div', { class: 'uc-status-title', text: tr('Luker is up to date.') }),
                h('div', { class: 'uc-status-meta', text: metaParts.join(' · ') })));
            if (currentResult?.reason === 'ahead_of_ring') {
                bodyEl.appendChild(buildCallout(
                    'info',
                    'info',
                    null,
                    tr('The installed version is newer than the latest release on this channel.'),
                ));
            }
            return;
        }

        if (modalState === 'running' || modalState === 'completed') {
            renderRunningOrCompletedBody();
            return;
        }

        if (currentResult) {
            renderActionableDetails();
        }
    };

    const renderFooter = () => {
        while (footLinksEl.firstChild) footLinksEl.removeChild(footLinksEl.firstChild);
        while (footActionsEl.firstChild) footActionsEl.removeChild(footActionsEl.firstChild);

        if (modalState !== 'checking') {
            const linkMeta = getFooterLinkMeta(currentResult, tr);
            if (linkMeta?.url) {
                const anchor = createSafeLink(linkMeta.url, `${linkMeta.label} ↗`, 'lw-link uc-foot-link', win);
                if (anchor) footLinksEl.appendChild(anchor);
            }
        }

        const isActionable = ACTIONABLE_STATUSES.has(modalState);
        const secondaryLabel = isActionable ? tr('Later') : tr('Close');
        const closeActionBtn = button(secondaryLabel, () => { void closeModal(); }, {
            ghost: true,
            disabled: modalState === 'running',
        });
        footActionsEl.appendChild(closeActionBtn);

        if (isActionable) {
            const actionMeta = getPrimaryActionMeta(currentResult, tr);
            if (actionMeta) {
                const label = currentResult?.action?.kind === 'docker-instructions' && dockerCopied
                    ? tr('Copied!')
                    : actionMeta.label;
                const iconName = currentResult?.action?.kind === 'docker-instructions' && dockerCopied
                    ? 'check'
                    : actionMeta.icon;
                footActionsEl.appendChild(button(label, () => { void executePrimaryAction(); }, {
                    iconName,
                    primary: true,
                }));
            }
        } else if (modalState === 'completed' && executionOutcome?.failed) {
            footActionsEl.appendChild(button(tr('Retry'), () => { void executePrimaryAction(); }, {
                iconName: 'refresh',
                primary: true,
            }));
        }
    };

    const render = () => {
        const hadFocusInside = panel.contains(doc.activeElement);
        const selectHadFocus = doc.activeElement === ringSelect;
        renderHeader();
        renderEnvStrip();
        renderBody();
        renderFooter();
        if (hadFocusInside && !selectHadFocus && !panel.contains(doc.activeElement)) {
            panel.focus({ preventScroll: true });
        }
    };

    const handleDockerCopy = async (cmdText) => {
        const copied = await copyTextWithWindow(cmdText, win);
        if (copied) {
            dockerCopied = true;
            render();
        }
    };

    const runDesktopInstallFlow = async (result, myRunSeq) => {
        const bridge = win?.LukerDesktop;
        const asset = result?.action?.asset;
        executionOutcome = {
            mode: 'desktop',
            fileName: String(asset?.name || '').trim(),
            received: 0,
            total: Number(asset?.size) || 0,
            failed: false,
            successMessage: '',
            errorMessage: '',
        };

        try {
            if (!bridge || typeof bridge.installUpdateFromUrl !== 'function') {
                throw new Error(tr('Desktop update bridge is unavailable.'));
            }
            const safeAssetUrl = resolveSafeHttpUrl(asset?.url);
            if (!asset?.name || !safeAssetUrl) {
                throw new Error(tr('Release does not include a compatible installer asset.'));
            }

            modalState = 'running';
            render();

            const handleProgress = (progress) => {
                if (lifecycle.isSettled() || myRunSeq !== runSeq || executionOutcome?.mode !== 'desktop') {
                    return;
                }
                const received = Math.max(0, Number(progress?.received) || 0);
                const total = Math.max(0, Number(progress?.total) || executionOutcome.total || 0);
                executionOutcome.received = received;
                executionOutcome.total = total;
                render();
            };

            clearProgressBridge();
            if (typeof bridge.onUpdateProgress === 'function') {
                bridge.onUpdateProgress(handleProgress);
                progressCleanup = () => {
                    try {
                        bridge.onUpdateProgress(null);
                    } catch {
                        // Ignore cleanup errors on teardown.
                    }
                };
            }

            await bridge.installUpdateFromUrl(safeAssetUrl, asset.name);
            if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
            const flavour = String(bridge.installFlavour || '').trim().toLowerCase();
            executionOutcome.received = executionOutcome.total || executionOutcome.received;
            executionOutcome.failed = false;
            executionOutcome.successMessage = flavour === 'appimage'
                ? tr('Application file replaced. Restart Luker to use the new version.')
                : tr('Installer downloaded and opened.');
            modalState = 'completed';
            render();
        } catch (error) {
            if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
            executionOutcome.failed = true;
            executionOutcome.errorMessage = String(error?.message || error || tr('Desktop download failed.'));
            modalState = 'completed';
            render();
        } finally {
            clearProgressBridge();
        }
    };

    const runAndroidInstallFlow = async (result) => {
        const bridge = win?.LukerAndroid;
        const asset = result?.action?.asset;
        if (!bridge || typeof bridge.installApkFromUrl !== 'function') {
            throw new Error(tr('Android update bridge is unavailable.'));
        }
        const safeApkUrl = resolveSafeHttpUrl(asset?.url);
        if (!asset?.name || !safeApkUrl) {
            throw new Error(tr('Release does not include a compatible APK asset.'));
        }
        bridge.installApkFromUrl(safeApkUrl, asset.name);
        executionOutcome = {
            mode: 'android',
            assetName: asset.name,
            failed: false,
            successMessage: tr('APK download started. The system installer will open once the download finishes.'),
            errorMessage: '',
        };
        modalState = 'completed';
        render();
    };

    const getNodeStatusLabel = (status, isNpm) => {
        switch (status) {
            case 'running':
                return isNpm ? tr('Updating npm package…') : tr('Updating repository…');
            case 'succeeded':
                return tr('Update Complete');
            case 'failed':
                return tr('Update Failed');
            default:
                return tr('Preparing update…');
        }
    };

    const pushLogLine = (level, message, timestamp = Date.now()) => {
        const text = String(message ?? '').trimEnd();
        if (!text) return;
        const time = formatTime(timestamp, { seconds: true }) || '--:--:--';
        logEntries.push({
            level: level || 'info',
            time,
            message: text,
            formatted: `[${time}] ${text}`,
        });
    };

    const runNodeSelfUpdateFlow = async (result, myRunSeq) => {
        const isNpm = result?.current?.deploymentKind === 'npm' || result?.action?.kind === 'self-update-npm';
        logEntries = [];
        modalState = 'running';
        executionOutcome = {
            mode: 'node',
            statusLabel: tr('Submitting update request…'),
            failed: false,
            restartRecommended: false,
            successMessage: '',
            errorMessage: '',
            logsCopied: false,
        };
        render();

        try {
            const startResult = await onRunAction?.(result);
            if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
            if (startResult?.alreadyRunning) {
                pushLogLine('info', tr('An update task is already running. Attaching to the current task…'));
            } else if (startResult?.started) {
                pushLogLine('info', tr('Update task started.'));
            }
            render();

            let sinceId = 0;
            const seenIds = new Set();
            let finalState = null;

            while (!lifecycle.isSettled() && myRunSeq === runSeq) {
                if (typeof fetchUpdateStatus !== 'function') {
                    throw new Error(tr('Update status payload is invalid.'));
                }
                const payload = await fetchUpdateStatus({ sinceId, limit: 600 });
                if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
                const gitState = payload?.git;
                if (!gitState) {
                    throw new Error(tr('Update status payload is invalid.'));
                }
                finalState = gitState;
                executionOutcome.statusLabel = getNodeStatusLabel(String(gitState.status || 'idle'), isNpm);

                const logs = Array.isArray(gitState.logs) ? gitState.logs : [];
                for (const entry of logs) {
                    const id = Number(entry?.id);
                    if (Number.isFinite(id)) {
                        if (seenIds.has(id)) continue;
                        seenIds.add(id);
                        sinceId = Math.max(sinceId, id);
                    }
                    pushLogLine(entry?.level, entry?.message, entry?.timestamp);
                }

                if (!gitState.running && ['succeeded', 'failed', 'idle'].includes(String(gitState.status || ''))) {
                    break;
                }
                render();
                await delayImpl(pollIntervalMs);
            }

            if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
            if (!finalState) {
                throw new Error(tr('Update finished without status.'));
            }
            if (finalState.status === 'failed') {
                throw new Error(String(finalState.lastError || tr('Update Failed')));
            }

            executionOutcome.failed = false;
            executionOutcome.restartRecommended = Boolean(finalState.restartRecommended);
            executionOutcome.statusLabel = tr('Update Complete');
            executionOutcome.successMessage = finalState.updated
                ? tr('Luker update completed.')
                : tr('Luker is already up to date.');
            modalState = 'completed';
            render();
        } catch (error) {
            if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
            const message = String(error?.message || error || tr('Update Failed'));
            if (!logEntries.some((entry) => entry.message === message)) {
                pushLogLine('error', message);
            }
            executionOutcome.failed = true;
            executionOutcome.statusLabel = tr('Update Failed');
            executionOutcome.errorMessage = message;
            modalState = 'completed';
            render();
        }
    };

    const executePrimaryAction = async () => {
        if (modalState === 'running' || !currentResult) return;
        const result = currentResult;
        const kind = result.action?.kind || 'none';
        const myRunSeq = ++runSeq;

        if (kind === 'self-update-git' || kind === 'self-update-npm') {
            await runNodeSelfUpdateFlow(result, myRunSeq);
            return;
        }

        if (typeof onRunAction === 'function') {
            try {
                const customOutcome = await onRunAction(result);
                if (customOutcome?.handled === true || lifecycle.isSettled()) {
                    return;
                }
            } catch (error) {
                if (lifecycle.isSettled() || myRunSeq !== runSeq) return;
                const message = String(error?.message || error || tr('Update Failed'));
                if (kind === 'desktop-install' || kind === 'android-install') {
                    executionOutcome = {
                        mode: kind === 'desktop-install' ? 'desktop' : 'android',
                        fileName: String(result.action?.asset?.name || '').trim(),
                        assetName: String(result.action?.asset?.name || '').trim(),
                        received: 0,
                        total: Number(result.action?.asset?.size) || 0,
                        failed: true,
                        successMessage: '',
                        errorMessage: message,
                    };
                    modalState = 'completed';
                    render();
                } else {
                    win?.toastr?.error?.(message);
                }
                return;
            }
        }

        if (kind === 'desktop-install') {
            await runDesktopInstallFlow(result, myRunSeq);
            return;
        }

        if (kind === 'android-install') {
            try {
                await runAndroidInstallFlow(result);
            } catch (error) {
                executionOutcome = {
                    mode: 'android',
                    assetName: result.action?.asset?.name || '',
                    failed: true,
                    successMessage: '',
                    errorMessage: String(error?.message || error || tr('Update Failed')),
                };
                modalState = 'completed';
                render();
            }
            return;
        }

        if (kind === 'docker-instructions') {
            const commands = Array.isArray(result.action?.dockerCommands) && result.action.dockerCommands.length > 0
                ? result.action.dockerCommands
                : [`docker pull ${result.action?.dockerImage || 'ghcr.io/funnycups/luker:latest'}`];
            await handleDockerCopy(commands.join('\n'));
            return;
        }

        if (kind === 'external-release' || kind === 'external-actions' || kind === 'external-repo') {
            const url = result.action?.workflowUrl || result.action?.url || result.target?.htmlUrl;
            if (!openExternalUpdateUrl(url, win)) {
                win?.toastr?.error?.(tr('Unable to open external update URL.'));
            }
        }
    };

    return new Promise((resolve) => {
        closeModal = () => {
            if (modalState === 'running') return;
            if (lifecycle.cleanup()) {
                resolve();
            }
        };

        render();
        lifecycle.mount(closeModal);

        if (!currentResult && typeof onRetryCheck === 'function') {
            void runCheckWithToken(activeRing, () => onRetryCheck(activeRing));
        }
    });
}

/**
 * Coordinates startup update checks, onboarding, manual checks, and settings dropdown ring changes.
 * @param {{
 *   getRequestHeaders: () => Record<string, string>,
 *   isAdmin: () => boolean,
 *   getVersionData: () => Promise<any> | any,
 *   onRingPersisted?: (ring: 'release' | 'prerelease' | 'dev') => void,
 *   translate?: (key: string) => string,
 *   fetchImpl?: typeof fetch,
 *   delayImpl?: (ms: number) => Promise<void>,
 *   win?: Window | any,
 *   doc?: Document,
 * }} options
 */
export function createUpdateCenterController({
    getRequestHeaders,
    isAdmin,
    getVersionData,
    onRingPersisted = null,
    translate = null,
    fetchImpl = globalThis.fetch,
    delayImpl = defaultDelay,
    win = globalThis.window,
    doc = globalThis.document,
} = {}) {
    const tr = makeTranslator(translate);
    let knownRing;
    let ringPersistSeq = 0;
    let startupPromptShown = false;
    let activeModalPromise = null;

    const getHost = () => doc?.body || win?.document?.body || document.body;

    const extractHttpError = async (response, fallbackMsg) => {
        try {
            const payload = await response.json();
            const detail = payload?.error || payload?.message;
            if (detail) return String(detail);
        } catch {
            // Keep HTTP status fallback.
        }
        return fallbackMsg;
    };

    const resolveCurrentRing = (versionData) => {
        if (knownRing !== undefined) {
            return knownRing;
        }
        return normalizeRing(versionData?.updateRing) ?? null;
    };

    const persistRing = async (nextRing) => {
        const normalized = normalizeRing(nextRing);
        if (!normalized) {
            throw new Error('Invalid update ring');
        }
        const mySeq = ++ringPersistSeq;
        let response;
        try {
            response = await fetchImpl('/api/users/update/ring', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ ring: normalized }),
            });
        } catch (error) {
            if (mySeq !== ringPersistSeq) {
                return { ring: normalized, stale: true };
            }
            throw error;
        }
        if (!response.ok) {
            const message = await extractHttpError(response, tr('Failed to save update channel: HTTP ${0}', response.status));
            if (mySeq !== ringPersistSeq) {
                return { ring: normalized, stale: true };
            }
            throw new Error(message);
        }
        const saved = await response.json().catch(() => ({ ring: normalized }));
        if (mySeq !== ringPersistSeq) {
            return { ring: normalizeRing(saved?.ring) || normalized, stale: true };
        }
        knownRing = normalizeRing(saved?.ring) || normalized;
        onRingPersisted?.(knownRing);
        return { ring: knownRing, stale: false };
    };

    const requestUpdateCheck = async ({ ring = undefined, manual = false, versionData = null } = {}) => {
        const body = {
            client: detectUpdateClient(win),
            manual: Boolean(manual),
        };
        if (ring !== undefined && ring !== null) {
            body.ring = ring;
        }
        const response = await fetchImpl('/api/system/update-check', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(body),
        });
        if (!response.ok) {
            const message = await extractHttpError(response, tr('Update check failed: HTTP ${0}', response.status));
            if (!manual) {
                throw new Error(message);
            }
            return {
                ringConfigured: Boolean(ring),
                ring: ring ?? null,
                updateCheckFailed: true,
                updateCheckError: message,
                isLatest: true,
                autoPromptSuppressed: true,
                status: 'error',
                reason: null,
                current: versionData ? {
                    version: String(versionData.lukerVersion || 'UNKNOWN'),
                    revision: versionData.gitRevision ?? null,
                    branch: versionData.gitBranch ?? null,
                    tag: versionData.gitTag ?? null,
                    deploymentKind: versionData.deploymentKind || 'packaged',
                    gitManageable: Boolean(versionData.gitManageable),
                    gitBlockedReason: null,
                    packageName: versionData.packageName ?? null,
                } : null,
                target: null,
                action: { kind: 'none' },
            };
        }
        return await response.json();
    };

    const safeManualCheck = async ({ ring, versionData }) => {
        try {
            return await requestUpdateCheck({ ring, manual: true, versionData });
        } catch (error) {
            return {
                ringConfigured: Boolean(ring),
                ring: ring ?? null,
                updateCheckFailed: true,
                updateCheckError: String(error?.message || error || tr('Unknown error')),
                isLatest: true,
                autoPromptSuppressed: true,
                status: 'error',
                reason: null,
                current: null,
                target: null,
                action: { kind: 'none' },
            };
        }
    };

    const startServerUpdate = async (result) => {
        const kind = result?.action?.kind;
        if (kind !== 'self-update-git' && kind !== 'self-update-npm') {
            return { handled: false };
        }
        const payload = {
            ring: normalizeRing(result?.ring) || knownRing,
        };
        if (result?.target?.tagName) {
            payload.targetTag = result.target.tagName;
        }
        if (result?.target?.version && (result?.current?.deploymentKind === 'npm' || kind === 'self-update-npm')) {
            payload.targetVersion = result.target.version;
        }
        const response = await fetchImpl('/api/users/update/start', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify(payload),
        });
        if (response.status === 409) {
            const body = await response.json().catch(() => ({}));
            return { started: false, alreadyRunning: true, runId: body?.runId ?? null };
        }
        if (!response.ok) {
            throw new Error(await extractHttpError(response, tr('Failed to start update: HTTP ${0}', response.status)));
        }
        return await response.json();
    };

    const fetchUpdateStatus = async ({ sinceId = 0, limit = 600 } = {}) => {
        const response = await fetchImpl('/api/users/update/status', {
            method: 'POST',
            headers: getRequestHeaders(),
            body: JSON.stringify({ sinceId, limit }),
        });
        if (!response.ok) {
            throw new Error(await extractHttpError(response, tr('Failed to load update status: HTTP ${0}', response.status)));
        }
        return await response.json();
    };

    const openUpdateCenter = ({ initialResult = null, ring = null, versionData = null } = {}) => {
        if (activeModalPromise) {
            return activeModalPromise;
        }
        const modalPromise = showUpdateCenterModal({
            initialResult,
            ring,
            getCurrentRing: () => resolveCurrentRing(versionData),
            onRingChange: async (nextRing) => {
                const persisted = await persistRing(nextRing);
                if (persisted.stale) {
                    return null;
                }
                const capturedPersistSeq = ringPersistSeq;
                const result = await safeManualCheck({ ring: persisted.ring, versionData });
                if (capturedPersistSeq !== ringPersistSeq) {
                    return null;
                }
                return result;
            },
            onRetryCheck: async (checkRing) => await safeManualCheck({ ring: checkRing, versionData }),
            onRunAction: startServerUpdate,
            fetchUpdateStatus,
            host: getHost(),
            translate,
            win,
            delayImpl,
        }).finally(() => {
            if (activeModalPromise === modalPromise) {
                activeModalPromise = null;
            }
        });
        activeModalPromise = modalPromise;
        return modalPromise;
    };

    const runOnboardingFlow = async (versionData) => {
        if (activeModalPromise) {
            return activeModalPromise;
        }
        let confirmedRing = null;
        let checkResult = null;
        let staleConfirm = false;
        const onboardingPromise = showRingOnboardingModal({
            initialRing: 'prerelease',
            onConfirm: async (selectedRing) => {
                const persisted = await persistRing(selectedRing);
                if (persisted.stale) {
                    staleConfirm = true;
                    return;
                }
                const capturedPersistSeq = ringPersistSeq;
                confirmedRing = persisted.ring;
                const result = await safeManualCheck({ ring: confirmedRing, versionData });
                if (capturedPersistSeq !== ringPersistSeq) {
                    staleConfirm = true;
                    return;
                }
                checkResult = result;
            },
            host: getHost(),
            translate,
            win,
        }).finally(() => {
            if (activeModalPromise === onboardingPromise) {
                activeModalPromise = null;
            }
        });
        activeModalPromise = onboardingPromise;

        const outcome = await onboardingPromise;
        if (outcome !== 'confirmed' || staleConfirm || !checkResult) {
            return outcome;
        }

        if (checkResult.status === 'up_to_date') {
            win?.toastr?.success?.(
                tr('Switched to ${0} channel. Luker is up to date.', getRingLabel(confirmedRing, tr)),
                tr('Luker Update'),
            );
            return outcome;
        }

        await openUpdateCenter({
            initialResult: checkResult,
            ring: confirmedRing,
            versionData,
        });
        return outcome;
    };

    return {
        async runStartupCheck({ waitForPrerequisites = null } = {}) {
            const versionData = typeof getVersionData === 'function' ? await getVersionData() : getVersionData;
            if (!versionData || versionData.updateCheckDisabled === true) {
                return null;
            }
            if (!isAdmin?.()) {
                return null;
            }

            if (typeof waitForPrerequisites === 'function') {
                try {
                    await waitForPrerequisites();
                } catch (gateError) {
                    console.error('[update-center] Prerequisites gate failed:', gateError);
                }
            }

            const currentRing = resolveCurrentRing(versionData);
            if (!currentRing) {
                if (startupPromptShown) {
                    return null;
                }
                startupPromptShown = true;
                return await runOnboardingFlow(versionData);
            }

            try {
                const capturedPersistSeq = ringPersistSeq;
                const result = await requestUpdateCheck({ ring: currentRing, manual: false, versionData });
                if (
                    capturedPersistSeq !== ringPersistSeq
                    || resolveCurrentRing(versionData) !== currentRing
                    || activeModalPromise
                ) {
                    return null;
                }
                if (result?.status === 'error') {
                    console.warn('[update-center] Update check failed:', result.updateCheckError);
                    return result;
                }
                if (
                    result?.ringConfigured !== false
                    && result?.status === 'update_available'
                    && !result?.autoPromptSuppressed
                    && !startupPromptShown
                ) {
                    startupPromptShown = true;
                    await openUpdateCenter({ initialResult: result, ring: currentRing, versionData });
                }
                return result;
            } catch (error) {
                console.warn('[update-center] Background update check failed:', error);
                return null;
            }
        },

        async openManualCheck() {
            const versionData = typeof getVersionData === 'function' ? await getVersionData() : getVersionData;
            if (versionData?.updateCheckDisabled === true) {
                return null;
            }
            if (!isAdmin?.()) {
                win?.toastr?.error?.(tr('Only administrators can manage updates.'));
                return null;
            }
            if (activeModalPromise) {
                return activeModalPromise;
            }

            const currentRing = resolveCurrentRing(versionData);
            if (!currentRing) {
                return await runOnboardingFlow(versionData);
            }

            return await openUpdateCenter({
                initialResult: null,
                ring: currentRing,
                versionData,
            });
        },

        async changeRingFromSettings(ring) {
            const versionData = typeof getVersionData === 'function' ? await getVersionData() : getVersionData;
            if (versionData?.updateCheckDisabled === true) {
                return null;
            }
            if (!isAdmin?.()) {
                win?.toastr?.error?.(tr('Only administrators can manage updates.'));
                return null;
            }

            let persisted;
            try {
                persisted = await persistRing(ring);
            } catch (error) {
                win?.toastr?.error?.(String(error?.message || error || tr('Failed to save update channel.')));
                throw error;
            }
            if (persisted.stale) {
                return null;
            }

            const savedRing = persisted.ring;
            const capturedPersistSeq = ringPersistSeq;
            const result = await safeManualCheck({ ring: savedRing, versionData });
            if (capturedPersistSeq !== ringPersistSeq) {
                return null;
            }
            if (result.status === 'up_to_date') {
                win?.toastr?.success?.(
                    tr('Switched to ${0} channel. Luker is up to date.', getRingLabel(savedRing, tr)),
                    tr('Luker Update'),
                );
                return result;
            }

            await openUpdateCenter({
                initialResult: result,
                ring: savedRing,
                versionData,
            });
            return result;
        },
    };
}
