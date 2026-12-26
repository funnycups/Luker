// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Algorithm structure parameters for frontend performance monitoring and
 * native renderer-exit recovery guards. Each entry defines monitoring
 * semantics rather than an arbitrary payload or output limit.
 */
export const PERF_THRESHOLDS = Object.freeze({
    // Exclusive listener sync duration threshold (ms); values strictly above this allocate a hotspot record (aligns with the 50 ms long-task boundary).
    EVENT_SYNC_RECORD_MS: 50,
    // Single listener exclusive sync duration (ms) that triggers an event_blocking alert; matches the main-thread hard blocking threshold.
    EVENT_SYNC_ALERT_MS: 500,
    // Sliding window (ms) for aggregating repeated slow sync hits per (event, pluginId).
    EVENT_AGGREGATE_WINDOW_MS: 60_000,
    // Cumulative exclusive sync duration (ms) within EVENT_AGGREGATE_WINDOW_MS that triggers an event_blocking alert.
    EVENT_AGGREGATE_ALERT_MS: 1_500,
    // Minimum hit count required alongside EVENT_AGGREGATE_ALERT_MS to rule out a single isolated spike.
    EVENT_AGGREGATE_MIN_HITS: 2,
    // Causal correlation window (ms) attaching recent business events to subsequent long frames and DOM spikes.
    RECENT_EVENT_CONTEXT_WINDOW_MS: 2_000,
    // Sliding window (ms) for evaluating sustained main-thread blocking from LoAF / LongTask entries.
    LOAF_WINDOW_MS: 15_000,
    // Cumulative blocking duration (ms) within LOAF_WINDOW_MS that triggers a sustained_long_frames alert.
    LOAF_BLOCKING_ALERT_MS: 3_000,
    // Minimum long-frame count within LOAF_WINDOW_MS required alongside LOAF_BLOCKING_ALERT_MS.
    LOAF_MIN_COUNT: 3,
    // Single long-frame blocking duration (ms) severe enough to alert immediately.
    LOAF_SINGLE_FRAME_ALERT_MS: 1_000,
    // Foreground idle interval (ms) between DOM and same-origin iframe node-count probes.
    DOM_PROBE_INTERVAL_MS: 10_000,
    // Number of consecutive probes required to confirm a monotonic DOM growth slope.
    DOM_MONOTONIC_SAMPLES: 3,
    // Net node growth across DOM_MONOTONIC_SAMPLES consecutive probes that triggers a dom_growth alert.
    DOM_NET_GROWTH_ALERT: 5_000,
    // Total node count high-water mark that triggers a dom_growth alert when paired with positive growth.
    DOM_TOTAL_NODES_ALERT: 80_000,
    // Post-APP_READY grace period (ms) suppressing runtime lag and DOM growth alerts during initialization.
    STARTUP_GRACE_MS: 15_000,
    // Session-level cooldown (ms) after dismissing an alert for the same category or suspect source.
    ALERT_COOLDOWN_MS: 600_000,
    // Default on-demand Self-Profiler window (ms); spans 2-3 cycles of common 1 Hz timers.
    DEFAULT_PROFILE_DURATION_MS: 3_000,
    // Sliding window (ms) for detecting repeated renderer process exits.
    CRASH_LOOP_WINDOW_MS: 60_000,
    // Number of renderer exits within CRASH_LOOP_WINDOW_MS at which automatic silent reloads stop (2nd exit triggers fallback, tolerating 1 silent auto-reload).
    CRASH_LOOP_MAX_RELOADS: 2,
});
