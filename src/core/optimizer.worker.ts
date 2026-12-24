import type { MachineSettings, OptimizationSummary, PartContour } from '../types/cad';
import { autoOptimizeParts } from './optimizer';

export interface OptimizeWorkerRequest {
  id: number;
  parts: PartContour[];
  settings: MachineSettings;
}

export interface OptimizeWorkerResponse {
  id: number;
  progress?: number;
  result?: { parts: PartContour[]; summary: OptimizationSummary };
  error?: string;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<OptimizeWorkerRequest>) => void) | null;
  postMessage: (message: OptimizeWorkerResponse) => void;
};

workerScope.onmessage = (event: MessageEvent<OptimizeWorkerRequest>) => {
  const { id, parts, settings } = event.data;
  try {
    const result = autoOptimizeParts(parts, settings, (progress) =>
      workerScope.postMessage({ id, progress }),
    );
    workerScope.postMessage({ id, result });
  } catch (err) {
    const error = err instanceof Error ? err.message : 'Optimization failed in worker.';
    workerScope.postMessage({ id, error });
  }
};
