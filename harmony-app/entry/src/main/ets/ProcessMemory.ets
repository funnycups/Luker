import { hidebug, hilog } from '@kit.PerformanceAnalysisKit';
import { BYTES_PER_KIB, ProcessMemoryMetrics } from './NativeHealthStore';

const TAG: string = 'luker.memory';
const DOMAIN: number = 0xE1EC;

function readHidebugBytes(label: string, reader: () => bigint): number | null {
  try {
    const bytes: number = Number(reader()) * BYTES_PER_KIB;
    if (!Number.isFinite(bytes)) {
      hilog.error(DOMAIN, TAG, '%{public}s returned non-finite value', label);
      return null;
    }
    return bytes;
  } catch (e) {
    hilog.error(DOMAIN, TAG, '%{public}s failed: %{public}s', label, JSON.stringify(e));
    return null;
  }
}

export function sampleProcessMemoryBytes(): ProcessMemoryMetrics {
  return {
    pssBytes: readHidebugBytes('hidebug.getPss', () => hidebug.getPss()),
    vssBytes: readHidebugBytes('hidebug.getVss', () => hidebug.getVss()),
  };
}
