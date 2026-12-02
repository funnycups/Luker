export const killNode: (pid: number) => number;
export const startBackend: (params: string) => string;
export const getBackendStatus: () => string;
export const captureHeapSnapshot: (targetPath: string, allowedOrigin: string) => Promise<string>;
export const startPerformanceTrace: (targetPath: string, allowedOrigin: string) => Promise<string>;
export const stopPerformanceTrace: () => Promise<string>;
export const finalizePerformanceTrace: () => Promise<string>;
export const isPerformanceTraceRecording: () => boolean;
export const setTraceStateListener: (callback: ((savedPath: string) => void) | null) => void;
