import type { MachineSettings, OptimizationSummary, PartContour } from '../types/cad';
import type { OptimizeWorkerRequest, OptimizeWorkerResponse } from './optimizer.worker';

export type OptimizeResult = {
  parts: PartContour[];
  summary: OptimizationSummary;
};

interface PendingJob {
  resolve: (result: OptimizeResult) => void;
  reject: (err: Error) => void;
}

export class OptimizeCancelledError extends Error {
  constructor() {
    super('Optimization cancelled.');
    this.name = 'OptimizeCancelledError';
  }
}

let sharedWorker: Worker | null = null;
let nextJobId = 1;
let progressListener: ((fraction: number) => void) | null = null;
const pendingFallbackCancels = new Set<() => void>();

export function onOptimizeProgress(listener: typeof progressListener) {
  progressListener = listener;
}

export function cancelOptimize() {
  sharedWorker?.terminate();
  sharedWorker = null;
  for (const job of pendingJobs.values()) job.reject(new OptimizeCancelledError());
  pendingJobs.clear();
  for (const cancel of pendingFallbackCancels) cancel();
  pendingFallbackCancels.clear();
}
const pendingJobs = new Map<number, PendingJob>();

function runOnMainThreadDeferred(
  parts: PartContour[],
  settings: MachineSettings,
): Promise<OptimizeResult> {
  return new Promise((resolve, reject) => {
    let frameId: number | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const cleanup = () => {
      pendingFallbackCancels.delete(cancel);
      if (frameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      cleanup();
      reject(new OptimizeCancelledError());
    };
    pendingFallbackCancels.add(cancel);

    const schedule = () => {
      frameId = null;
      timeoutId = setTimeout(async () => {
        timeoutId = null;
        if (cancelled) return;
        try {
          const { autoOptimizeParts } = await import('./optimizer');
          if (cancelled) return;
          resolve(autoOptimizeParts(parts, settings));
        } catch (err) {
          if (!cancelled) {
            reject(err instanceof Error ? err : new Error('Optimization failed.'));
          }
        } finally {
          cleanup();
        }
      }, 24);
    };
    if (typeof requestAnimationFrame === 'function') {
      frameId = requestAnimationFrame(() => schedule());
    } else {
      schedule();
    }
  });
}

function getOrCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (sharedWorker) return sharedWorker;
  try {
    const worker = new Worker(new URL('./optimizer.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<OptimizeWorkerResponse>) => {
      const { id, result, error, progress } = event.data;
      if (progress !== undefined) {
        progressListener?.(progress);
        return;
      }
      const pending = pendingJobs.get(id);
      if (!pending) return;
      pendingJobs.delete(id);
      if (error || !result) {
        pending.reject(new Error(error || 'Optimization returned no result.'));
      } else {
        pending.resolve(result);
      }
    };
    worker.onerror = () => {
      // Reject any inflight worker jobs and tear down the broken worker
      for (const [id, pending] of pendingJobs.entries()) {
        pendingJobs.delete(id);
        pending.reject(new Error('Background worker error.'));
      }
      worker.terminate();
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
    };
    sharedWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

export async function runOptimizeAsync(
  parts: PartContour[],
  settings: MachineSettings,
): Promise<OptimizeResult> {
  const worker = getOrCreateWorker();
  if (!worker) {
    return runOnMainThreadDeferred(parts, settings);
  }

  return new Promise<OptimizeResult>((resolve, reject) => {
    const id = nextJobId++;
    pendingJobs.set(id, { resolve, reject });
    const payload: OptimizeWorkerRequest = { id, parts, settings };
    try {
      worker.postMessage(payload);
    } catch (err) {
      pendingJobs.delete(id);
      reject(err instanceof Error ? err : new Error('Could not start optimization worker.'));
    }
  });
}
