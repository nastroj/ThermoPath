import type { MachineSettings, OptimizationSummary, PartContour } from '../types/cad';
import {
  applyLayoutPatches,
  autoOptimizeParts,
  evaluateBeforeStats,
  evaluatePairsPatches,
  extractLayoutPatches,
  finalizeOptimizationResult,
  hasCustomTravelRoutes,
  normalizeUnmirroredParts,
  optimizeVariantLayout,
  refineCandidateLayout,
  repackRotatedCandidate,
  type BeforeStatsResult,
  type CompactPackingPassResult,
  type PartLayoutPatch,
  type RefinedCandidatePatchResult,
  type VariantPatchResult,
} from './optimizer';
import {
  getPackingStrategyIndices,
  runPackingStrategiesByIndices,
} from './optimizerNesting';

export interface WorkerJobInit {
  jobKey: number;
  parts: PartContour[];
  settings: MachineSettings;
}

export type OptimizeWorkerRequest =
  | {
      id: number;
      type: 'optimize';
      parts: PartContour[];
      settings: MachineSettings;
    }
  | {
      id: number;
      type: 'init_plan';
      jobKey: number;
      init: WorkerJobInit;
    }
  | {
      id: number;
      type: 'eval_before';
      jobKey: number;
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'pack_strategies';
      jobKey: number;
      strategyIndices: number[];
      rotationModeOverride?: MachineSettings['rotationMode'];
      allowMirroringOverride?: boolean;
      maxPassesOverride?: number;
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'refine_candidate';
      jobKey: number;
      candidatePatches: PartLayoutPatch[];
      rotationModeOverride?: MachineSettings['rotationMode'];
      allowMirroringOverride?: boolean;
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'repack_refined';
      jobKey: number;
      rotatedPatches: PartLayoutPatch[];
      rotationModeOverride?: MachineSettings['rotationMode'];
      allowMirroringOverride?: boolean;
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'optimize_variant';
      jobKey: number;
      rotationModeOverride?: MachineSettings['rotationMode'];
      allowMirroringOverride?: boolean;
      maxPackedCandidates?: number;
      maxPassesOverride?: number;
      seenRotSigs?: string[];
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'pack_pairs';
      jobKey: number;
      init?: WorkerJobInit;
    }
  | {
      id: number;
      type: 'finalize_optimize';
      jobKey: number;
      bestPatches: PartLayoutPatch[];
      bestScore: number;
      pairedPatches: PartLayoutPatch[] | null;
      precomputedBeforeStats?: BeforeStatsResult;
      elapsedOffsetMs: number;
      init?: WorkerJobInit;
    };

export interface OptimizeWorkerResponse {
  id: number;
  progress?: number;
  result?: { parts: PartContour[]; summary: OptimizationSummary };
  strategyIndices?: number[];
  beforeStats?: BeforeStatsResult;
  passResults?: CompactPackingPassResult[];
  refined?: RefinedCandidatePatchResult;
  repacked?: { patches: PartLayoutPatch[]; score: number };
  variant?: VariantPatchResult;
  pairedPatches?: PartLayoutPatch[] | null;
  error?: string;
}

interface CachedWorkerJob {
  jobKey: number;
  parts: PartContour[];
  baseParts: PartContour[];
  settings: MachineSettings;
  preserveCustomRoutes: boolean;
}

let cachedJob: CachedWorkerJob | null = null;

function ensureJob(jobKey: number, init?: WorkerJobInit): CachedWorkerJob {
  if (init && init.jobKey === jobKey) {
    if (!cachedJob || cachedJob.jobKey !== jobKey) {
      cachedJob = {
        jobKey,
        parts: init.parts,
        baseParts: normalizeUnmirroredParts(init.parts, init.settings.allowMirroring),
        settings: init.settings,
        preserveCustomRoutes: hasCustomTravelRoutes(init.parts),
      };
    }
    return cachedJob;
  }
  if (!cachedJob || cachedJob.jobKey !== jobKey) {
    throw new Error(`Worker missing cached job context (${jobKey}).`);
  }
  return cachedJob;
}

function buildVariantSettings(
  base: MachineSettings,
  rotationModeOverride?: MachineSettings['rotationMode'],
  allowMirroringOverride?: boolean,
): MachineSettings {
  if (rotationModeOverride === undefined && allowMirroringOverride === undefined) {
    return base;
  }
  return {
    ...base,
    rotationMode: rotationModeOverride ?? base.rotationMode,
    allowMirroring: allowMirroringOverride ?? base.allowMirroring,
  };
}

const workerScope =
  typeof self !== 'undefined'
    ? (self as unknown as {
        onmessage: ((event: MessageEvent<OptimizeWorkerRequest>) => void) | null;
        postMessage: (message: OptimizeWorkerResponse) => void;
      })
    : null;

if (workerScope) {
  workerScope.onmessage = (event: MessageEvent<OptimizeWorkerRequest>) => {
  const req = event.data;
  const { id } = req;
  try {
    switch (req.type) {
      case 'optimize': {
        const result = autoOptimizeParts(req.parts, req.settings, (progress) =>
          workerScope.postMessage({ id, progress }),
        );
        workerScope.postMessage({ id, result });
        break;
      }
      case 'init_plan': {
        const job = ensureJob(req.jobKey, req.init);
        const strategyIndices = job.preserveCustomRoutes
          ? []
          : getPackingStrategyIndices(job.baseParts, job.settings);
        workerScope.postMessage({ id, strategyIndices });
        break;
      }
      case 'eval_before': {
        const job = ensureJob(req.jobKey, req.init);
        const beforeStats = evaluateBeforeStats(job.parts, job.settings);
        workerScope.postMessage({ id, beforeStats });
        break;
      }
      case 'pack_strategies': {
        const job = ensureJob(req.jobKey, req.init);
        const varSettings = buildVariantSettings(
          job.settings,
          req.rotationModeOverride,
          req.allowMirroringOverride,
        );
        const variantInput = normalizeUnmirroredParts(job.baseParts, varSettings.allowMirroring);
        const rawResults = runPackingStrategiesByIndices(
          variantInput,
          varSettings,
          req.strategyIndices,
          req.maxPassesOverride,
        );
        const passResults: CompactPackingPassResult[] = rawResults.map((r) => ({
          strategyIndex: r.strategyIndex,
          patches: extractLayoutPatches(r.parts),
          score: r.score,
          sig: r.sig,
        }));
        workerScope.postMessage({ id, passResults });
        break;
      }
      case 'refine_candidate': {
        const job = ensureJob(req.jobKey, req.init);
        const varSettings = buildVariantSettings(
          job.settings,
          req.rotationModeOverride,
          req.allowMirroringOverride,
        );
        const variantInput = normalizeUnmirroredParts(job.baseParts, varSettings.allowMirroring);
        const candParts = applyLayoutPatches(variantInput, req.candidatePatches);
        const refined = refineCandidateLayout(candParts, varSettings);
        workerScope.postMessage({
          id,
          refined: {
            patches: extractLayoutPatches(refined.parts),
            score: refined.score,
            rotatedPatches: refined.rotatedForRepack
              ? extractLayoutPatches(refined.rotatedForRepack)
              : null,
            rotSig: refined.rotSig,
          },
        });
        break;
      }
      case 'repack_refined': {
        const job = ensureJob(req.jobKey, req.init);
        const varSettings = buildVariantSettings(
          job.settings,
          req.rotationModeOverride,
          req.allowMirroringOverride,
        );
        const variantInput = normalizeUnmirroredParts(job.baseParts, varSettings.allowMirroring);
        const rotatedParts = applyLayoutPatches(variantInput, req.rotatedPatches);
        const repacked = repackRotatedCandidate(rotatedParts, varSettings);
        workerScope.postMessage({
          id,
          repacked: {
            patches: extractLayoutPatches(repacked.parts),
            score: repacked.score,
          },
        });
        break;
      }
      case 'optimize_variant': {
        const job = ensureJob(req.jobKey, req.init);
        const varSettings = buildVariantSettings(
          job.settings,
          req.rotationModeOverride,
          req.allowMirroringOverride,
        );
        const seenSigs = req.seenRotSigs ? new Set(req.seenRotSigs) : undefined;
        const variant = optimizeVariantLayout(
          job.baseParts,
          varSettings,
          req.maxPackedCandidates ?? 1,
          req.maxPassesOverride,
          seenSigs,
          job.preserveCustomRoutes,
        );
        workerScope.postMessage({
          id,
          variant: {
            patches: extractLayoutPatches(variant.parts),
            score: variant.score,
            rotSig: variant.rotSig,
          },
        });
        break;
      }
      case 'pack_pairs': {
        const job = ensureJob(req.jobKey, req.init);
        const pairedPatches = job.preserveCustomRoutes
          ? null
          : evaluatePairsPatches(job.baseParts, job.settings);
        workerScope.postMessage({ id, pairedPatches });
        break;
      }
      case 'finalize_optimize': {
        const job = ensureJob(req.jobKey, req.init);
        const bestParts = applyLayoutPatches(job.baseParts, req.bestPatches);
        const pairedParts = req.pairedPatches
          ? applyLayoutPatches(job.baseParts, req.pairedPatches)
          : null;
        const startedAt = performance.now() - req.elapsedOffsetMs;
        const result = finalizeOptimizationResult(
          job.parts,
          job.baseParts,
          bestParts,
          req.bestScore,
          pairedParts,
          job.settings,
          startedAt,
          req.precomputedBeforeStats,
        );
        workerScope.postMessage({ id, result });
        break;
      }
    }
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Optimization failed in worker.';
      workerScope.postMessage({ id, error });
    }
  };
}
