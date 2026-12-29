// SPDX-License-Identifier: AGPL-3.0-or-later

import { morphdom } from '../../lib.js';

/**
 * Tracks the last template-authored default `open` state for each live
 * `<details>` element so user toggles stay preserved across re-renders while
 * untouched elements still follow template changes.
 *
 * @type {WeakMap<Element, boolean>}
 */
const lastTemplateDefaultOpen = new WeakMap();

/**
 * Returns the explicit HTML `id` of an element, guarding against DOM clobbering
 * (e.g. `<form><input name="id"></form>` where `.id` is an Element).
 *
 * @param {Node | null | undefined} node
 * @returns {string | undefined}
 */
function getExplicitNodeId(node) {
    if (!node || node.nodeType !== 1) {
        return undefined;
    }
    const element = /** @type {Element} */ (node);
    const attrId = element.getAttribute?.('id');
    if (attrId) {
        return attrId;
    }
    return typeof element.id === 'string' && element.id ? element.id : undefined;
}

/**
 * Returns normalized text of a `<details>` element's first direct `<summary>`
 * child, or an empty string if none exists. Direct-child traversal avoids
 * picking up `<summary>` nodes from nested `<details>` blocks.
 *
 * @param {Element} detailsEl
 * @returns {string}
 */
function getDirectSummaryText(detailsEl) {
    for (let child = detailsEl.firstElementChild; child; child = child.nextElementSibling) {
        if (child.nodeName === 'SUMMARY') {
            return (child.textContent ?? '').replace(/\s+/g, ' ').trim();
        }
    }
    return '';
}

/**
 * Builds transient matching keys for `<details>` elements whose
 * `(summaryText, occurrenceIndex)` signature appears in both trees.
 *
 * Elements present on only one side (for example, while a `<summary>` is still
 * streaming character by character) are intentionally left unkeyed so morphdom
 * falls back to positional reuse instead of discarding the live element.
 *
 * @param {Element} fromRoot
 * @param {Element} toRoot
 * @returns {WeakMap<Node, string> | null}
 */
function buildDetailsNodeKeys(fromRoot, toRoot) {
    const fromDetails = fromRoot.getElementsByTagName('details');
    if (fromDetails.length === 0) {
        return null;
    }
    const toDetails = toRoot.getElementsByTagName('details');
    if (toDetails.length === 0) {
        return null;
    }

    /** @type {Map<string, Element>} */
    const fromBySig = new Map();
    /** @type {Map<string, number>} */
    const fromCounts = new Map();
    for (let i = 0; i < fromDetails.length; i++) {
        const el = fromDetails[i];
        if (getExplicitNodeId(el)) {
            continue;
        }
        const summary = getDirectSummaryText(el);
        if (!summary) {
            continue;
        }
        const count = fromCounts.get(summary) ?? 0;
        fromCounts.set(summary, count + 1);
        fromBySig.set(`${count}:${summary}`, el);
    }

    if (fromBySig.size === 0) {
        return null;
    }

    /** @type {WeakMap<Node, string>} */
    const nodeKeys = new WeakMap();
    /** @type {Map<string, number>} */
    const toCounts = new Map();
    let matched = 0;
    for (let i = 0; i < toDetails.length; i++) {
        const el = toDetails[i];
        if (getExplicitNodeId(el)) {
            continue;
        }
        const summary = getDirectSummaryText(el);
        if (!summary) {
            continue;
        }
        const count = toCounts.get(summary) ?? 0;
        toCounts.set(summary, count + 1);
        const sig = `${count}:${summary}`;
        const matchingFrom = fromBySig.get(sig);
        if (matchingFrom) {
            const key = `\0details:${sig}`;
            nodeKeys.set(matchingFrom, key);
            nodeKeys.set(el, key);
            matched += 1;
        }
    }

    return matched > 0 ? nodeKeys : null;
}

/**
 * Determines whether a live `<details>` element and an incoming `<details>`
 * represent the same logical disclosure block when matched positionally.
 *
 * @param {Element} fromEl
 * @param {Element} toEl
 * @returns {boolean}
 */
function isSameLogicalDetails(fromEl, toEl) {
    const fromId = getExplicitNodeId(fromEl);
    const toId = getExplicitNodeId(toEl);
    if (fromId || toId) {
        return fromId === toId;
    }

    const fromSummary = getDirectSummaryText(fromEl);
    const toSummary = getDirectSummaryText(toEl);
    if (!fromSummary) {
        return true;
    }

    // Same label, or label still streaming longer token by token.
    return fromSummary === toSummary || toSummary.startsWith(fromSummary);
}

/**
 * Parses `htmlContent` into a detached element backed by an inert `<template>`
 * document when available so uninserted media elements do not trigger eager
 * network fetches before morphdom attaches them to the live DOM.
 *
 * @param {HTMLElement} containerElement
 * @param {string} htmlContent
 * @returns {HTMLElement}
 */
function createDetachedTarget(containerElement, htmlContent) {
    const ownerDoc = containerElement.ownerDocument;
    if (ownerDoc && typeof ownerDoc.createElement === 'function') {
        const template = ownerDoc.createElement('template');
        const inertDoc = template.content?.ownerDocument;
        if (inertDoc && typeof inertDoc.createElement === 'function') {
            const target = inertDoc.createElement(containerElement.tagName || 'div');
            target.innerHTML = htmlContent;
            return target;
        }
    }
    const target = /** @type {HTMLElement} */ (containerElement.cloneNode(false));
    target.innerHTML = htmlContent;
    return target;
}

/**
 * Incrementally morphs rendered message HTML into `containerElement` while
 * preserving live DOM nodes and interactive `<details>` open/closed state.
 *
 * @param {HTMLElement | null | undefined} containerElement Target message container (e.g. `.mes_text` or `.mes_reasoning`).
 * @param {string} htmlContent Sanitized HTML string to render inside `containerElement`.
 * @param {object} [options]
 * @param {(targetElement: HTMLElement) => void} [options.prepareTarget] Optional post-parse transform applied to the detached target before morphing (e.g. stream fade-in text segmentation).
 */
export function morphMessageHtml(containerElement, htmlContent, { prepareTarget } = {}) {
    if (!containerElement) {
        return;
    }

    const html = String(htmlContent ?? '');
    if (typeof containerElement.getElementsByTagName !== 'function' || typeof containerElement.cloneNode !== 'function') {
        containerElement.innerHTML = html;
        return;
    }

    const targetElement = createDetachedTarget(containerElement, html);
    if (typeof prepareTarget === 'function') {
        prepareTarget(targetElement);
    }

    const detailsKeys = buildDetailsNodeKeys(containerElement, targetElement);

    morphdom(containerElement, targetElement, {
        childrenOnly: true,
        getNodeKey(node) {
            return getExplicitNodeId(node) ?? detailsKeys?.get(node);
        },
        onBeforeElUpdated(fromEl, toEl) {
            if (fromEl.nodeName === 'DETAILS' && toEl.nodeName === 'DETAILS') {
                const nextDefaultOpen = toEl.hasAttribute('open');
                const currentOpen = Boolean(/** @type {HTMLDetailsElement} */ (fromEl).open);

                if (isSameLogicalDetails(fromEl, toEl)) {
                    const prevDefaultOpen = lastTemplateDefaultOpen.get(fromEl);
                    const shouldPreserveCurrent = prevDefaultOpen === undefined
                        ? currentOpen !== nextDefaultOpen
                        : currentOpen !== prevDefaultOpen;

                    if (shouldPreserveCurrent) {
                        if (currentOpen) {
                            toEl.setAttribute('open', '');
                        } else {
                            toEl.removeAttribute('open');
                        }
                    }
                }

                lastTemplateDefaultOpen.set(fromEl, nextDefaultOpen);
            }
            return true;
        },
        onNodeAdded(node) {
            if (node.nodeType === 1 && node.nodeName === 'DETAILS') {
                lastTemplateDefaultOpen.set(/** @type {Element} */ (node), /** @type {Element} */ (node).hasAttribute('open'));
            }
        },
    });
}
