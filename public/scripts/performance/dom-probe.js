// SPDX-License-Identifier: AGPL-3.0-or-later

import { PERF_THRESHOLDS } from './thresholds.js';

function defaultNow() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function getIframeBaseKey(frame, index) {
    if (frame.id) {
        return `id:${frame.id}`;
    }
    if (frame.src) {
        return `src:${frame.src}`;
    }
    if (frame.isSrcdoc) {
        return `srcdoc:${index}`;
    }
    return `index:${index}`;
}

function readNodeCount(doc) {
    if (!doc || typeof doc.getElementsByTagName !== 'function') {
        return 0;
    }
    const nodes = doc.getElementsByTagName('*');
    return Number.isFinite(nodes?.length) ? nodes.length : 0;
}

function readTopContainers(doc) {
    if (!doc || typeof doc.getElementById !== 'function') {
        return null;
    }
    const holder = doc.getElementById('top-settings-holder');
    const chat = doc.getElementById('chat');
    if (!holder && !chat) {
        return null;
    }

    /** @type {Record<string, { nodes: number, open: boolean }>} */
    const drawers = {};
    if (holder && holder.children) {
        for (let i = 0; i < holder.children.length; i += 1) {
            const wrapper = holder.children[i];
            if (!wrapper) {
                continue;
            }
            if (wrapper.classList?.contains('drawer-content')) {
                const key = String(wrapper.id || `drawer_${i}`);
                drawers[key] = {
                    nodes: readNodeCount(wrapper),
                    open: Boolean(wrapper.classList.contains('openDrawer')),
                };
                continue;
            }
            const subChildren = wrapper.children;
            if (!subChildren) {
                continue;
            }
            for (let j = 0; j < subChildren.length; j += 1) {
                const child = subChildren[j];
                if (child?.classList?.contains('drawer-content')) {
                    const key = String(child.id || wrapper.id || `drawer_${i}_${j}`);
                    drawers[key] = {
                        nodes: readNodeCount(child),
                        open: Boolean(child.classList.contains('openDrawer')),
                    };
                }
            }
        }
    }

    return {
        topSettingsHolder: holder ? readNodeCount(holder) : 0,
        chat: chat ? readNodeCount(chat) : 0,
        drawers,
    };
}

function cloneTopContainers(topContainers) {
    if (!topContainers || typeof topContainers !== 'object') {
        return null;
    }
    const drawers = {};
    if (topContainers.drawers && typeof topContainers.drawers === 'object') {
        for (const [key, value] of Object.entries(topContainers.drawers)) {
            drawers[key] = { ...value };
        }
    }
    return {
        topSettingsHolder: topContainers.topSettingsHolder,
        chat: topContainers.chat,
        drawers,
    };
}

function isStrictlyIncreasing(values) {
    if (values.length < 2) {
        return false;
    }
    for (let i = 1; i < values.length; i += 1) {
        if (values[i] <= values[i - 1]) {
            return false;
        }
    }
    return true;
}

/**
 * Creates a low-frequency DOM and same-origin iframe node-count probe that
 * runs during foreground idle periods and detects monotonic node growth.
 * Uses getElementsByTagName('*').length and never calls querySelectorAll('*').
 *
 * @param {{
 *   documentRef?: Document | null,
 *   now?: () => number,
 *   scheduleIdle?: (callback: () => void) => unknown,
 *   onAlert?: (alert: object) => void,
 * }} [options]
 */
export function createDomProbe(options = {}) {
    const documentRef = options.documentRef !== undefined
        ? options.documentRef
        : (typeof document !== 'undefined' ? document : null);
    const now = typeof options.now === 'function' ? options.now : defaultNow;
    const customScheduleIdle = typeof options.scheduleIdle === 'function' ? options.scheduleIdle : null;
    const onAlert = typeof options.onAlert === 'function' ? options.onAlert : null;

    // Algorithm structure window: 1 baseline plus DOM_MONOTONIC_SAMPLES consecutive probe intervals.
    const requiredWindowSamples = PERF_THRESHOLDS.DOM_MONOTONIC_SAMPLES + 1;
    /** @type {Array<{ at: number, atIso: string, mainNodes: number, iframeTotalNodes: number, totalNodes: number, iframes: Array<{ index: number, key: string, occurrence: number, id: string, src: string, className: string, isSrcdoc: boolean, crossOrigin: boolean, nodes: number | null }> }>} */
    const samples = [];

    let running = false;
    let timerId = null;
    let idleHandle = null;
    /** @type {'none' | 'idle' | 'timeout' | 'custom'} */
    let idleKind = 'none';
    let scheduleGeneration = 0;

    function isVisible() {
        if (!documentRef) {
            return false;
        }
        return documentRef.visibilityState === undefined || documentRef.visibilityState === 'visible';
    }

    function readSnapshot() {
        const at = now();
        const atIso = new Date().toISOString();

        if (!documentRef || typeof documentRef.getElementsByTagName !== 'function') {
            return {
                at,
                atIso,
                mainNodes: 0,
                iframeTotalNodes: 0,
                totalNodes: 0,
                iframes: [],
                topContainers: null,
            };
        }

        const mainNodes = readNodeCount(documentRef);
        const topContainers = readTopContainers(documentRef);
        const frameElements = documentRef.getElementsByTagName('iframe') ?? [];
        const iframes = [];
        const baseKeyCounts = new Map();
        let iframeTotalNodes = 0;

        for (let i = 0; i < frameElements.length; i += 1) {
            const frame = frameElements[i];
            const id = String(frame?.id || '');
            const src = String(frame?.src || (typeof frame?.getAttribute === 'function' ? frame.getAttribute('src') || '' : ''));
            const className = typeof frame?.className === 'string' ? frame.className : '';
            const isSrcdoc = Boolean(
                (typeof frame?.hasAttribute === 'function' && frame.hasAttribute('srcdoc'))
                || (typeof frame?.getAttribute === 'function' && frame.getAttribute('srcdoc') !== null),
            );

            let crossOrigin = false;
            let nodes = null;
            try {
                const contentDoc = frame?.contentDocument;
                if (!contentDoc || typeof contentDoc.getElementsByTagName !== 'function') {
                    crossOrigin = true;
                } else {
                    nodes = readNodeCount(contentDoc);
                    iframeTotalNodes += nodes;
                }
            } catch {
                // Cross-origin frame access throws SecurityError; record metadata only.
                crossOrigin = true;
                nodes = null;
            }

            const baseKey = getIframeBaseKey({ id, src, isSrcdoc }, i);
            const occurrence = baseKeyCounts.get(baseKey) ?? 0;
            baseKeyCounts.set(baseKey, occurrence + 1);
            const key = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`;
            iframes.push({
                index: i,
                key,
                occurrence,
                id,
                src,
                className,
                isSrcdoc,
                crossOrigin,
                nodes,
            });
        }

        return {
            at,
            atIso,
            mainNodes,
            iframeTotalNodes,
            totalNodes: mainNodes + iframeTotalNodes,
            iframes,
            topContainers,
        };
    }

    function evaluateGrowthAlert() {
        if (!onAlert || samples.length < requiredWindowSamples) {
            return;
        }

        const first = samples[0];
        const latest = samples[samples.length - 1];
        const windowSec = Math.max(0, (latest.at - first.at) / 1000);

        /** @type {Array<{ triggerRule: string, suspectKey: string, target: string, netGrowthNodes: number, totalNodes: number, mainNodes: number, iframe?: object }>} */
        const monotonicCandidates = [];

        const mainSeries = samples.map((s) => s.mainNodes);
        const mainNet = latest.mainNodes - first.mainNodes;
        if (isStrictlyIncreasing(mainSeries) && mainNet >= PERF_THRESHOLDS.DOM_NET_GROWTH_ALERT) {
            monotonicCandidates.push({
                triggerRule: 'monotonic_growth',
                suspectKey: 'dom_growth|main',
                target: 'main document',
                netGrowthNodes: mainNet,
                totalNodes: latest.totalNodes,
                mainNodes: latest.mainNodes,
            });
        }

        for (const frame of latest.iframes) {
            if (frame.crossOrigin || frame.nodes === null) {
                continue;
            }
            const series = [];
            let complete = true;
            for (const sample of samples) {
                const match = sample.iframes.find((candidate) => candidate.key === frame.key);
                if (!match || match.crossOrigin || match.nodes === null) {
                    complete = false;
                    break;
                }
                series.push(match.nodes);
            }
            if (!complete) {
                continue;
            }
            const frameNet = series[series.length - 1] - series[0];
            if (isStrictlyIncreasing(series) && frameNet >= PERF_THRESHOLDS.DOM_NET_GROWTH_ALERT) {
                const frameLabel = frame.id
                    ? (frame.occurrence > 0 ? `${frame.id}#${frame.occurrence}` : frame.id)
                    : (frame.src
                        ? (frame.occurrence > 0 ? `${frame.src}#${frame.occurrence}` : frame.src)
                        : (frame.isSrcdoc ? `about:srcdoc#${frame.index}` : `iframe[${frame.index}]`));
                monotonicCandidates.push({
                    triggerRule: 'monotonic_growth',
                    suspectKey: `dom_growth|iframe:${frameLabel}`,
                    target: `iframe (${frameLabel})`,
                    netGrowthNodes: frameNet,
                    totalNodes: latest.totalNodes,
                    mainNodes: latest.mainNodes,
                    iframe: { ...frame },
                });
            }
        }

        if (monotonicCandidates.length > 0) {
            monotonicCandidates.sort((a, b) => b.netGrowthNodes - a.netGrowthNodes);
            const winner = monotonicCandidates[0];
            onAlert({
                kind: 'dom_growth',
                triggerRule: winner.triggerRule,
                suspectKey: winner.suspectKey,
                target: winner.target,
                netGrowthNodes: winner.netGrowthNodes,
                windowSec,
                mainNodes: winner.mainNodes,
                totalNodes: winner.totalNodes,
                iframe: winner.iframe ?? null,
                summary: `DOM nodes in ${winner.target} grew monotonically by +${winner.netGrowthNodes} over ${Math.round(windowSec)} s`,
                at: latest.at,
            });
            return;
        }

        const totalSeries = samples.map((s) => s.totalNodes);
        const totalNet = latest.totalNodes - first.totalNodes;
        if (isStrictlyIncreasing(totalSeries) && totalNet >= PERF_THRESHOLDS.DOM_NET_GROWTH_ALERT) {
            onAlert({
                kind: 'dom_growth',
                triggerRule: 'monotonic_growth',
                suspectKey: 'dom_growth|total',
                target: 'page total',
                netGrowthNodes: totalNet,
                windowSec,
                mainNodes: latest.mainNodes,
                totalNodes: latest.totalNodes,
                iframe: null,
                summary: `Total DOM nodes grew monotonically by +${totalNet} over ${Math.round(windowSec)} s`,
                at: latest.at,
            });
            return;
        }

        if (latest.totalNodes >= PERF_THRESHOLDS.DOM_TOTAL_NODES_ALERT && isStrictlyIncreasing(totalSeries)) {
            onAlert({
                kind: 'dom_growth',
                triggerRule: 'high_water_growth',
                suspectKey: 'dom_growth|total',
                target: 'page total',
                netGrowthNodes: totalNet,
                windowSec,
                mainNodes: latest.mainNodes,
                totalNodes: latest.totalNodes,
                iframe: null,
                summary: `Total DOM nodes reached ${latest.totalNodes} with sustained growth (+${totalNet} over ${Math.round(windowSec)} s)`,
                at: latest.at,
            });
        }
    }

    function sampleNow() {
        const snapshot = readSnapshot();
        samples.push(snapshot);
        if (samples.length > requiredWindowSamples) {
            samples.splice(0, samples.length - requiredWindowSamples);
        }
        evaluateGrowthAlert();
        return {
            ...snapshot,
            iframes: snapshot.iframes.map((f) => ({ ...f })),
            topContainers: cloneTopContainers(snapshot.topContainers),
        };
    }

    function getTrendSnapshot() {
        const first = samples[0] ?? null;
        const latest = samples[samples.length - 1] ?? null;
        return {
            samples: samples.map((s) => ({
                at: s.at,
                atIso: s.atIso,
                mainNodes: s.mainNodes,
                iframeTotalNodes: s.iframeTotalNodes,
                totalNodes: s.totalNodes,
            })),
            mainNodes: latest ? latest.mainNodes : 0,
            iframeTotalNodes: latest ? latest.iframeTotalNodes : 0,
            totalNodes: latest ? latest.totalNodes : 0,
            netGrowthNodes: samples.length >= 2 ? latest.totalNodes - first.totalNodes : 0,
            windowSec: samples.length >= 2 ? Math.max(0, (latest.at - first.at) / 1000) : 0,
            iframes: latest ? latest.iframes.map((f) => ({ ...f })) : [],
            topContainers: latest ? cloneTopContainers(latest.topContainers) : readTopContainers(documentRef),
        };
    }

    function getInjectedScripts() {
        if (!documentRef || typeof documentRef.getElementsByTagName !== 'function') {
            return [];
        }
        const scriptElements = documentRef.getElementsByTagName('script') ?? [];
        const scripts = [];
        for (let i = 0; i < scriptElements.length; i += 1) {
            const el = scriptElements[i];
            scripts.push({
                src: String(el?.src || ''),
                async: Boolean(el?.async),
                defer: Boolean(el?.defer),
            });
        }
        return scripts;
    }

    function captureDiff(baseline = null) {
        const effectiveBaseline = baseline ?? (samples[samples.length - 1] ?? null);
        const current = readSnapshot();
        if (!effectiveBaseline) {
            return {
                elapsedMs: 0,
                before: null,
                after: {
                    mainNodes: current.mainNodes,
                    iframeTotalNodes: current.iframeTotalNodes,
                    totalNodes: current.totalNodes,
                },
                mainDelta: 0,
                iframeTotalDelta: 0,
                totalDelta: 0,
                iframeDeltas: current.iframes.map((f) => ({
                    key: f.key,
                    id: f.id,
                    src: f.src,
                    isSrcdoc: f.isSrcdoc,
                    crossOrigin: f.crossOrigin,
                    beforeNodes: null,
                    afterNodes: f.nodes,
                    deltaNodes: null,
                })),
            };
        }

        const beforeFramesByKey = new Map();
        for (const f of effectiveBaseline.iframes ?? []) {
            beforeFramesByKey.set(f.key, f);
        }
        const seenKeys = new Set();
        const iframeDeltas = [];

        for (const afterFrame of current.iframes) {
            seenKeys.add(afterFrame.key);
            const beforeFrame = beforeFramesByKey.get(afterFrame.key) ?? null;
            const beforeNodes = beforeFrame ? beforeFrame.nodes : null;
            const afterNodes = afterFrame.nodes;
            let deltaNodes = null;
            if (!afterFrame.crossOrigin && afterNodes !== null) {
                deltaNodes = beforeNodes !== null ? afterNodes - beforeNodes : afterNodes;
            }
            iframeDeltas.push({
                key: afterFrame.key,
                id: afterFrame.id,
                src: afterFrame.src,
                isSrcdoc: afterFrame.isSrcdoc,
                crossOrigin: afterFrame.crossOrigin,
                beforeNodes,
                afterNodes,
                deltaNodes,
            });
        }

        for (const beforeFrame of effectiveBaseline.iframes ?? []) {
            if (seenKeys.has(beforeFrame.key)) {
                continue;
            }
            const beforeNodes = beforeFrame.nodes;
            iframeDeltas.push({
                key: beforeFrame.key,
                id: beforeFrame.id,
                src: beforeFrame.src,
                isSrcdoc: beforeFrame.isSrcdoc,
                crossOrigin: beforeFrame.crossOrigin,
                beforeNodes,
                afterNodes: null,
                deltaNodes: !beforeFrame.crossOrigin && beforeNodes !== null ? -beforeNodes : null,
            });
        }

        return {
            elapsedMs: Math.max(0, current.at - effectiveBaseline.at),
            before: {
                mainNodes: effectiveBaseline.mainNodes,
                iframeTotalNodes: effectiveBaseline.iframeTotalNodes,
                totalNodes: effectiveBaseline.totalNodes,
            },
            after: {
                mainNodes: current.mainNodes,
                iframeTotalNodes: current.iframeTotalNodes,
                totalNodes: current.totalNodes,
            },
            mainDelta: current.mainNodes - effectiveBaseline.mainNodes,
            iframeTotalDelta: current.iframeTotalNodes - effectiveBaseline.iframeTotalNodes,
            totalDelta: current.totalNodes - effectiveBaseline.totalNodes,
            iframeDeltas,
        };
    }

    function clearScheduled() {
        scheduleGeneration += 1;
        if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
        }
        if (idleHandle !== null) {
            if (idleKind === 'idle' && typeof globalThis.cancelIdleCallback === 'function') {
                globalThis.cancelIdleCallback(idleHandle);
            } else if (idleKind === 'timeout') {
                clearTimeout(idleHandle);
            }
        }
        idleHandle = null;
        idleKind = 'none';
    }

    function runIdleCallback(generation) {
        if (generation !== scheduleGeneration || !running || !isVisible()) {
            return;
        }
        idleHandle = null;
        idleKind = 'none';
        sampleNow();
        scheduleNext();
    }

    function scheduleNext() {
        clearScheduled();
        if (!running || !isVisible()) {
            return;
        }
        const generation = scheduleGeneration;
        timerId = setTimeout(() => {
            if (generation !== scheduleGeneration || !running || !isVisible()) {
                return;
            }
            timerId = null;
            if (customScheduleIdle) {
                idleKind = 'custom';
                idleHandle = customScheduleIdle(() => runIdleCallback(generation));
            } else if (typeof globalThis.requestIdleCallback === 'function') {
                idleKind = 'idle';
                idleHandle = globalThis.requestIdleCallback(() => runIdleCallback(generation));
            } else {
                idleKind = 'timeout';
                idleHandle = setTimeout(() => runIdleCallback(generation), 0);
            }
        }, PERF_THRESHOLDS.DOM_PROBE_INTERVAL_MS);
    }

    function handleVisibilityChange() {
        if (!running) {
            return;
        }
        if (isVisible()) {
            scheduleNext();
        } else {
            clearScheduled();
        }
    }

    function start() {
        if (running) {
            return;
        }
        running = true;
        if (documentRef && typeof documentRef.addEventListener === 'function') {
            documentRef.addEventListener('visibilitychange', handleVisibilityChange);
        }
        if (isVisible()) {
            scheduleNext();
        }
    }

    function stop() {
        if (!running) {
            return;
        }
        running = false;
        clearScheduled();
        if (documentRef && typeof documentRef.removeEventListener === 'function') {
            documentRef.removeEventListener('visibilitychange', handleVisibilityChange);
        }
    }

    function readClonedSnapshot() {
        const snapshot = readSnapshot();
        return {
            ...snapshot,
            iframes: snapshot.iframes.map((f) => ({ ...f })),
            topContainers: cloneTopContainers(snapshot.topContainers),
        };
    }

    return {
        start,
        stop,
        readSnapshot: readClonedSnapshot,
        sampleNow,
        getTrendSnapshot,
        getInjectedScripts,
        captureDiff,
    };
}
