import { AbilityConstant, AbilityStage } from '@kit.AbilityKit';
import { installCrashWatcher } from './crash/CrashCapture';
import {
  MemoryPressureEvent,
  MemoryPressureReason,
  ProcessMemoryMetrics,
  notifyMemoryPressureListener,
  sharedNativeHealthStore,
} from './NativeHealthStore';
import { sampleProcessMemoryBytes } from './ProcessMemory';

function mapMemoryLevel(level: AbilityConstant.MemoryLevel): MemoryPressureReason | null {
  if (level === AbilityConstant.MemoryLevel.MEMORY_LEVEL_CRITICAL) {
    return 'MEMORY_LEVEL_CRITICAL';
  }
  if (level === AbilityConstant.MemoryLevel.MEMORY_LEVEL_LOW) {
    return 'MEMORY_LEVEL_LOW';
  }
  return null;
}

export default class LukerAbilityStage extends AbilityStage {
  onCreate(): void {
    installCrashWatcher(this.context.filesDir);
  }

  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    const reason: MemoryPressureReason | null = mapMemoryLevel(level);
    if (reason === null) {
      return;
    }
    const memory: ProcessMemoryMetrics = sampleProcessMemoryBytes();
    const event: MemoryPressureEvent = sharedNativeHealthStore.recordMemoryLevel(
      reason,
      memory.pssBytes,
      memory.vssBytes,
      Date.now(),
    );
    notifyMemoryPressureListener(event);
  }
}
