import { describe, it, expect } from '@ohos/hypium';
import {
  CRASH_LOOP_WINDOW_MS,
  MemoryPressureEvent,
  NativeHealthSnapshot,
  NativeHealthStore,
  PRESSURE_EVENT_RING_CAPACITY,
  RendererExitEvent,
  RendererRecoveryAction,
} from '../main/ets/NativeHealthStore';

export default function nativeHealthStoreTest(): void {
  describe('NativeHealthStore', () => {
    it('auto-reloads first crash, consumes exit once, trips circuit breaker within 60s, and resets after 60s', 0, () => {
      const store: NativeHealthStore = new NativeHealthStore();

      const firstAction: RendererRecoveryAction = store.recordRendererExit(2, 102400, 512000, 10_000);
      expect(firstAction).assertEqual('auto_reload');

      const rawFirst: string = store.consumePendingRendererExitJson();
      expect(rawFirst.length > 0).assertTrue();
      const first: RendererExitEvent = JSON.parse(rawFirst) as RendererExitEvent;
      expect(first.platform).assertEqual('harmony');
      expect(first.kind).assertEqual('renderer_recovered');
      expect(first.severity).assertEqual('critical');
      expect(first.reason).assertEqual('render_exited');
      expect(first.timestamp).assertEqual(10_000);
      expect(first.shouldPrompt).assertTrue();
      expect(first.exitStatus).assertEqual(2);
      expect(first.crashLoopDetected).assertFalse();
      expect(first.processMemory.pssBytes).assertEqual(102400);
      expect(first.processMemory.vssBytes).assertEqual(512000);
      expect(first.systemMemory).assertNull();
      expect(first.previousCrash.renderExitReason).assertEqual(2);
      expect(first.previousCrash.pssBytes).assertEqual(102400);
      expect(first.previousCrash.vssBytes).assertEqual(512000);
      expect(first.previousCrash.crashLoopDetected).assertFalse();

      expect(store.consumePendingRendererExitJson()).assertEqual('');

      const secondAction: RendererRecoveryAction = store.recordRendererExit(3, 204800, 614400, 10_000 + CRASH_LOOP_WINDOW_MS);
      expect(secondAction).assertEqual('fallback_native_ui');
      const second: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(second.severity).assertEqual('critical');
      expect(second.shouldPrompt).assertTrue();
      expect(second.exitStatus).assertEqual(3);
      expect(second.crashLoopDetected).assertTrue();
      expect(second.previousCrash.crashLoopDetected).assertTrue();

      const afterWindowAction: RendererRecoveryAction = store.recordRendererExit(4, 153600, 563200, 10_000 + CRASH_LOOP_WINDOW_MS + CRASH_LOOP_WINDOW_MS + 1);
      expect(afterWindowAction).assertEqual('auto_reload');
      const third: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(third.severity).assertEqual('critical');
      expect(third.shouldPrompt).assertTrue();
      expect(third.exitStatus).assertEqual(4);
      expect(third.crashLoopDetected).assertFalse();
    });

    it('keeps non-crash exit reasons non-prompting and out of the crash-loop breaker', 0, () => {
      const store: NativeHealthStore = new NativeHealthStore();

      const a0: RendererRecoveryAction = store.recordRendererExit(0, 65536, 262144, 10_000);
      expect(a0).assertEqual('auto_reload');
      const p0: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(p0.severity).assertEqual('warning');
      expect(p0.shouldPrompt).assertFalse();
      expect(p0.crashLoopDetected).assertFalse();
      expect(p0.exitStatus).assertEqual(0);

      const a1: RendererRecoveryAction = store.recordRendererExit(1, 65536, 262144, 20_000);
      expect(a1).assertEqual('auto_reload');
      const p1: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(p1.severity).assertEqual('warning');
      expect(p1.shouldPrompt).assertFalse();
      expect(p1.crashLoopDetected).assertFalse();
      expect(p1.exitStatus).assertEqual(1);

      const crashAfterNonCrash: RendererRecoveryAction = store.recordRendererExit(2, 98304, 393216, 25_000);
      expect(crashAfterNonCrash).assertEqual('auto_reload');
      const p2: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(p2.severity).assertEqual('critical');
      expect(p2.shouldPrompt).assertTrue();
      expect(p2.crashLoopDetected).assertFalse();
    });

    it('records memory pressure events and builds snapshot retaining last exit and bounded ring', 0, () => {
      const store: NativeHealthStore = new NativeHealthStore();

      const low: MemoryPressureEvent = store.recordMemoryLevel('MEMORY_LEVEL_LOW', 81920, 327680, 40_000);
      expect(low.platform).assertEqual('harmony');
      expect(low.kind).assertEqual('memory_pressure');
      expect(low.severity).assertEqual('warning');
      expect(low.reason).assertEqual('MEMORY_LEVEL_LOW');
      expect(low.shouldPrompt).assertFalse();
      expect(low.processMemory.pssBytes).assertEqual(81920);
      expect(low.processMemory.vssBytes).assertEqual(327680);
      expect(low.systemMemory).assertNull();
      expect(low.previousCrash).assertNull();

      const critical: MemoryPressureEvent = store.recordMemoryLevel('MEMORY_LEVEL_CRITICAL', 163840, 655360, 50_000);
      expect(critical.platform).assertEqual('harmony');
      expect(critical.kind).assertEqual('memory_pressure');
      expect(critical.severity).assertEqual('critical');
      expect(critical.reason).assertEqual('MEMORY_LEVEL_CRITICAL');
      expect(critical.shouldPrompt).assertTrue();
      expect(critical.processMemory.pssBytes).assertEqual(163840);
      expect(critical.processMemory.vssBytes).assertEqual(655360);
      expect(critical.systemMemory).assertNull();
      expect(critical.previousCrash).assertNull();

      store.recordRendererExit(2, 163840, 655360, 55_000);
      expect(store.consumePendingRendererExitJson().length > 0).assertTrue();

      const snapshot: NativeHealthSnapshot = JSON.parse(store.buildSnapshotJson(131072, 524288)) as NativeHealthSnapshot;
      expect(snapshot.platform).assertEqual('harmony');
      expect(snapshot.current.pssBytes).assertEqual(131072);
      expect(snapshot.current.vssBytes).assertEqual(524288);
      expect(snapshot.recentPressureEvents.length).assertEqual(2);
      expect(snapshot.recentPressureEvents[1].reason).assertEqual('MEMORY_LEVEL_CRITICAL');
      expect(snapshot.pendingOrLastRendererExit !== null).assertTrue();
      if (snapshot.pendingOrLastRendererExit !== null) {
        expect(snapshot.pendingOrLastRendererExit.exitStatus).assertEqual(2);
      }
      expect(snapshot.cdpMetricsSeries.length).assertEqual(0);

      for (let i = 0; i < PRESSURE_EVENT_RING_CAPACITY + 3; i++) {
        store.recordMemoryLevel('MEMORY_LEVEL_LOW', i * 1024, i * 2048, 60_000 + i);
      }
      const bounded: NativeHealthSnapshot = JSON.parse(store.buildSnapshotJson(0, 0)) as NativeHealthSnapshot;
      expect(bounded.recentPressureEvents.length).assertEqual(PRESSURE_EVENT_RING_CAPACITY);
      expect(bounded.recentPressureEvents[0].timestamp).assertEqual(60_000 + 3);
      expect(bounded.recentPressureEvents[PRESSURE_EVENT_RING_CAPACITY - 1].timestamp)
        .assertEqual(60_000 + PRESSURE_EVENT_RING_CAPACITY + 2);
    });

    it('preserves unconsumed crash pendingRendererExit across non-crash exit until a subsequent crash', 0, () => {
      const store: NativeHealthStore = new NativeHealthStore();

      expect(store.recordRendererExit(2, 102400, 512000, 10_000)).assertEqual('auto_reload');
      expect(store.recordRendererExit(0, 81920, 409600, 12_000)).assertEqual('auto_reload');

      const snapshotBeforeConsume: NativeHealthSnapshot = JSON.parse(store.buildSnapshotJson(81920, 409600)) as NativeHealthSnapshot;
      expect(snapshotBeforeConsume.pendingOrLastRendererExit !== null).assertTrue();
      if (snapshotBeforeConsume.pendingOrLastRendererExit !== null) {
        expect(snapshotBeforeConsume.pendingOrLastRendererExit.shouldPrompt).assertTrue();
        expect(snapshotBeforeConsume.pendingOrLastRendererExit.exitStatus).assertEqual(2);
      }

      expect(store.recordRendererExit(3, 120000, 600000, 15_000)).assertEqual('fallback_native_ui');
      const consumed: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(consumed.shouldPrompt).assertTrue();
      expect(consumed.exitStatus).assertEqual(3);
      expect(consumed.crashLoopDetected).assertTrue();
      expect(store.consumePendingRendererExitJson()).assertEqual('');

      expect(store.recordRendererExit(2, 100000, 500000, 90_000)).assertEqual('auto_reload');
      expect(store.recordRendererExit(1, 90000, 450000, 91_000)).assertEqual('auto_reload');
      const preserved: RendererExitEvent = JSON.parse(store.consumePendingRendererExitJson()) as RendererExitEvent;
      expect(preserved.shouldPrompt).assertTrue();
      expect(preserved.exitStatus).assertEqual(2);
      expect(preserved.crashLoopDetected).assertFalse();
    });
  });
}
