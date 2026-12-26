import { isArkWebCrashReason } from './crash/CrashSummary';

export const PLATFORM_HARMONY: string = 'harmony';
export const KIND_MEMORY_PRESSURE: string = 'memory_pressure';
export const KIND_RENDERER_RECOVERED: string = 'renderer_recovered';
export const REASON_RENDER_EXITED: string = 'render_exited';
export const SEVERITY_WARNING: NativeHealthSeverity = 'warning';
export const SEVERITY_CRITICAL: NativeHealthSeverity = 'critical';
export const BYTES_PER_KIB: number = 1024;

// Algorithmic sliding window defining when repeated crash exits trip the crash-loop circuit breaker.
export const CRASH_LOOP_WINDOW_MS: number = 60_000;

// Algorithmic threshold: second crash exit within CRASH_LOOP_WINDOW_MS pauses automatic reloads.
export const CRASH_LOOP_THRESHOLD: number = 2;

// downstream-limit(hardware): bounds the in-process memory-pressure ring so repeated
// OS memory callbacks do not accumulate unbounded JSON payloads inside the host process.
export const PRESSURE_EVENT_RING_CAPACITY: number = 32;

export type MemoryPressureReason = 'MEMORY_LEVEL_LOW' | 'MEMORY_LEVEL_CRITICAL';
export type NativeHealthSeverity = 'warning' | 'critical';
export type RendererRecoveryAction = 'auto_reload' | 'fallback_native_ui';
export type MemoryPressureListener = (event: MemoryPressureEvent) => void;

export interface ProcessMemoryMetrics {
  pssBytes: number | null;
  vssBytes: number | null;
}

export interface MemoryPressureEvent {
  platform: string;
  kind: string;
  severity: NativeHealthSeverity;
  reason: MemoryPressureReason;
  timestamp: number;
  shouldPrompt: boolean;
  processMemory: ProcessMemoryMetrics;
  systemMemory: null;
  previousCrash: null;
}

export interface PreviousArkWebCrash {
  renderExitReason: number;
  pssBytes: number | null;
  vssBytes: number | null;
  crashLoopDetected: boolean;
}

export interface RendererExitEvent {
  platform: string;
  kind: string;
  severity: NativeHealthSeverity;
  reason: string;
  timestamp: number;
  shouldPrompt: boolean;
  exitStatus: number;
  crashLoopDetected: boolean;
  processMemory: ProcessMemoryMetrics;
  systemMemory: null;
  previousCrash: PreviousArkWebCrash;
}

export interface NativeHealthSnapshot {
  platform: string;
  current: ProcessMemoryMetrics;
  recentPressureEvents: MemoryPressureEvent[];
  pendingOrLastRendererExit: RendererExitEvent | null;
  cdpMetricsSeries: Object[];
}

function cloneProcessMemory(memory: ProcessMemoryMetrics): ProcessMemoryMetrics {
  return {
    pssBytes: memory.pssBytes,
    vssBytes: memory.vssBytes,
  };
}

function cloneMemoryPressureEvent(event: MemoryPressureEvent): MemoryPressureEvent {
  return {
    platform: event.platform,
    kind: event.kind,
    severity: event.severity,
    reason: event.reason,
    timestamp: event.timestamp,
    shouldPrompt: event.shouldPrompt,
    processMemory: cloneProcessMemory(event.processMemory),
    systemMemory: null,
    previousCrash: null,
  };
}

function cloneRendererExitEvent(event: RendererExitEvent): RendererExitEvent {
  return {
    platform: event.platform,
    kind: event.kind,
    severity: event.severity,
    reason: event.reason,
    timestamp: event.timestamp,
    shouldPrompt: event.shouldPrompt,
    exitStatus: event.exitStatus,
    crashLoopDetected: event.crashLoopDetected,
    processMemory: cloneProcessMemory(event.processMemory),
    systemMemory: null,
    previousCrash: {
      renderExitReason: event.previousCrash.renderExitReason,
      pssBytes: event.previousCrash.pssBytes,
      vssBytes: event.previousCrash.vssBytes,
      crashLoopDetected: event.previousCrash.crashLoopDetected,
    },
  };
}

/**
 * Pure ArkTS state holder and JSON serializer for HarmonyOS native memory
 * pressure events, ArkWeb renderer exit history, and the 60 s crash-loop
 * circuit breaker exposed on `window.LukerHarmony`.
 */
export class NativeHealthStore {
  private recentPressureEvents: MemoryPressureEvent[] = [];
  private recentCrashTimestamps: number[] = [];
  private pendingRendererExit: RendererExitEvent | null = null;
  private lastRendererExit: RendererExitEvent | null = null;

  recordMemoryLevel(
    level: MemoryPressureReason,
    pssBytes: number | null,
    vssBytes: number | null,
    nowMs: number = Date.now(),
  ): MemoryPressureEvent {
    const severity: NativeHealthSeverity = level === 'MEMORY_LEVEL_CRITICAL'
      ? SEVERITY_CRITICAL
      : SEVERITY_WARNING;
    const event: MemoryPressureEvent = {
      platform: PLATFORM_HARMONY,
      kind: KIND_MEMORY_PRESSURE,
      severity: severity,
      reason: level,
      timestamp: nowMs,
      shouldPrompt: severity === SEVERITY_CRITICAL,
      processMemory: {
        pssBytes: pssBytes,
        vssBytes: vssBytes,
      },
      systemMemory: null,
      previousCrash: null,
    };
    if (this.recentPressureEvents.length >= PRESSURE_EVENT_RING_CAPACITY) {
      this.recentPressureEvents.shift();
    }
    this.recentPressureEvents.push(cloneMemoryPressureEvent(event));
    return cloneMemoryPressureEvent(event);
  }

  recordRendererExit(
    reason: number,
    pssBytes: number | null,
    vssBytes: number | null,
    nowMs: number = Date.now(),
  ): RendererRecoveryAction {
    const isCrash: boolean = isArkWebCrashReason(reason);
    let action: RendererRecoveryAction = 'auto_reload';
    if (isCrash) {
      this.pruneExpiredCrashTimes(nowMs);
      this.recentCrashTimestamps.push(nowMs);
      if (this.recentCrashTimestamps.length >= CRASH_LOOP_THRESHOLD) {
        action = 'fallback_native_ui';
      }
    }
    const crashLoopDetected: boolean = action === 'fallback_native_ui';
    const severity: NativeHealthSeverity = isCrash ? SEVERITY_CRITICAL : SEVERITY_WARNING;
    const payload: RendererExitEvent = {
      platform: PLATFORM_HARMONY,
      kind: KIND_RENDERER_RECOVERED,
      severity: severity,
      reason: REASON_RENDER_EXITED,
      timestamp: nowMs,
      shouldPrompt: isCrash,
      exitStatus: reason,
      crashLoopDetected: crashLoopDetected,
      processMemory: {
        pssBytes: pssBytes,
        vssBytes: vssBytes,
      },
      systemMemory: null,
      previousCrash: {
        renderExitReason: reason,
        pssBytes: pssBytes,
        vssBytes: vssBytes,
        crashLoopDetected: crashLoopDetected,
      },
    };
    if (isCrash || this.pendingRendererExit === null || !this.pendingRendererExit.shouldPrompt) {
      this.pendingRendererExit = payload;
    }
    this.lastRendererExit = payload;
    return action;
  }

  consumePendingRendererExitJson(): string {
    if (this.pendingRendererExit === null) {
      return '';
    }
    const pending: RendererExitEvent = this.pendingRendererExit;
    this.pendingRendererExit = null;
    return JSON.stringify(pending);
  }

  buildSnapshotJson(pssBytes: number | null, vssBytes: number | null): string {
    const pressureCopy: MemoryPressureEvent[] = [];
    for (let i = 0; i < this.recentPressureEvents.length; i++) {
      pressureCopy.push(cloneMemoryPressureEvent(this.recentPressureEvents[i]));
    }
    const exitSource: RendererExitEvent | null = this.pendingRendererExit !== null
      ? this.pendingRendererExit
      : this.lastRendererExit;
    const snapshot: NativeHealthSnapshot = {
      platform: PLATFORM_HARMONY,
      current: {
        pssBytes: pssBytes,
        vssBytes: vssBytes,
      },
      recentPressureEvents: pressureCopy,
      pendingOrLastRendererExit: exitSource !== null ? cloneRendererExitEvent(exitSource) : null,
      cdpMetricsSeries: [],
    };
    return JSON.stringify(snapshot);
  }

  private pruneExpiredCrashTimes(nowMs: number): void {
    while (this.recentCrashTimestamps.length > 0) {
      const oldest: number = this.recentCrashTimestamps[0];
      if (nowMs - oldest > CRASH_LOOP_WINDOW_MS) {
        this.recentCrashTimestamps.shift();
      } else {
        break;
      }
    }
  }
}

export const sharedNativeHealthStore: NativeHealthStore = new NativeHealthStore();

let memoryPressureListener: MemoryPressureListener | null = null;

export function setMemoryPressureListener(listener: MemoryPressureListener | null): void {
  memoryPressureListener = listener;
}

export function notifyMemoryPressureListener(event: MemoryPressureEvent): void {
  if (memoryPressureListener !== null) {
    memoryPressureListener(cloneMemoryPressureEvent(event));
  }
}
