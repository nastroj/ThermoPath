import { isTopStartEdge, type MachineSettings, type OptimizationSummary, type PartContour } from '../types/cad';
import type { CompactPackingPassResult, PartLayoutPatch } from './optimizer';
import type { PackingScore } from './optimizerNesting';
import type {
  OptimizeWorkerRequest,
  OptimizeWorkerResponse,
  WorkerJobInit,
} from './optimizer.worker';

export type OptimizeResult = {
  parts: PartContour[];
  summary: OptimizationSummary;
};

interface PendingWorkerTask {
  worker: Worker;
  resolve: (response: OptimizeWorkerResponse) => void;
  reject: (err: Error) => void;
}

export class OptimizeCancelledError extends Error {
  constructor() {
    super('Optimization cancelled.');
    this.name = 'OptimizeCancelledError';
  }
}

const MAX_POOL_SIZE = 4;
const workerPool: Array<Worker | null> = [];
const workerJobKeyMap = new WeakMap<Worker, number>();
const pendingTasks = new Map<number, PendingWorkerTask>();
const pendingFallbackCancels = new Set<() => void>();

let nextJobId = 1;
let nextJobKey = 1;
let cancelEpoch = 0;
let progressListener: ((fraction: number) => void) | null = null;

export function onOptimizeProgress(listener: typeof progressListener) {
  progressListener = listener;
}

function getPoolTargetSize(): number {
  const hw =
    typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 2;
  return Math.max(1, Math.min(MAX_POOL_SIZE, Math.floor(hw) || 2));
}

function teardownWorkerPool() {
  for (let i = 0; i < workerPool.length; i++) {
    workerPool[i]?.terminate();
    workerPool[i] = null;
  }
  workerPool.length = 0;
}

export function cancelOptimize() {
  cancelEpoch++;
  teardownWorkerPool();
  for (const task of pendingTasks.values()) {
    task.reject(new OptimizeCancelledError());
  }
  pendingTasks.clear();
  for (const cancel of pendingFallbackCancels) cancel();
  pendingFallbackCancels.clear();
}

function isBetterPackingScore(
  candidate: PackingScore,
  best: PackingScore,
  preferTopStart = false,
): boolean {
  if (candidate.unplacedCount !== best.unplacedCount) {
    return candidate.unplacedCount < best.unplacedCount;
  }
  if (candidate.smoothTopCount !== best.smoothTopCount) {
    return candidate.smoothTopCount < best.smoothTopCount;
  }
  if (Math.abs(candidate.usedMaxX - best.usedMaxX) <= 16.0) {
    if (preferTopStart) {
      if (candidate.usedMaxY > best.usedMaxY + 2.0) return true;
      if (candidate.usedMaxY < best.usedMaxY - 2.0) return false;
    } else {
      if (candidate.usedMaxY < best.usedMaxY - 2.0) return true;
      if (candidate.usedMaxY > best.usedMaxY + 2.0) return false;
    }
  }
  if (candidate.usedMaxX < best.usedMaxX - 1.0) return true;
  if (candidate.usedMaxX > best.usedMaxX + 1.0) return false;
  if (candidate.area < best.area - 10) return true;
  if (candidate.area > best.area + 10) return false;
  if (Math.abs(candidate.usedMaxX - best.usedMaxX) > 0.1) {
    return candidate.usedMaxX < best.usedMaxX;
  }
  return candidate.rotChanges < best.rotChanges;
}

export function selectCandidatePatchLayouts(
  passResults: CompactPackingPassResult[],
  maxCandidates: number,
  preferTopStart = false,
): PartLayoutPatch[][] {
  const ordered = [...passResults].sort((a, b) => a.strategyIndex - b.strategyIndex);
  const deduped: CompactPackingPassResult[] = [];
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    if (!deduped.some((r) => r.sig === item.sig)) {
      deduped.push(item);
    }
  }

  deduped.sort((a, b) =>
    isBetterPackingScore(a.score, b.score, preferTopStart)
      ? -1
      : isBetterPackingScore(b.score, a.score, preferTopStart)
        ? 1
        : 0,
  );

  if (deduped.length === 0) return [];
  const bestScore = deduped[0].score;
  const filtered = deduped.filter(
    (r) =>
      r.score.unplacedCount === bestScore.unplacedCount &&
      r.score.smoothTopCount === bestScore.smoothTopCount &&
      r.score.usedMaxX <= bestScore.usedMaxX + 45,
  );
  return (filtered.length > 0 ? filtered : deduped)
    .slice(0, Math.max(1, maxCandidates))
    .map((r) => r.patches);
}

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
          resolve(autoOptimizeParts(parts, settings, (p) => progressListener?.(p)));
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

function getOrCreatePoolWorker(slotIndex: number): Worker | null {
  if (typeof Worker === 'undefined') return null;
  const existing = workerPool[slotIndex];
  if (existing) return existing;

  try {
    const worker = new Worker(new URL('./optimizer.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (event: MessageEvent<OptimizeWorkerResponse>) => {
      const msg = event.data;
      if (msg.progress !== undefined) {
        progressListener?.(msg.progress);
        return;
      }
      const pending = pendingTasks.get(msg.id);
      if (!pending) return;
      pendingTasks.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error));
      } else {
        pending.resolve(msg);
      }
    };
    worker.onerror = () => {
      for (const [id, pending] of pendingTasks.entries()) {
        if (pending.worker === worker) {
          pendingTasks.delete(id);
          pending.reject(new Error('Background worker error.'));
        }
      }
      worker.terminate();
      if (workerPool[slotIndex] === worker) {
        workerPool[slotIndex] = null;
      }
    };
    workerPool[slotIndex] = worker;
    return worker;
  } catch {
    return null;
  }
}

function sendWorkerTask(
  worker: Worker,
  epoch: number,
  buildRequest: (id: number) => OptimizeWorkerRequest,
): Promise<OptimizeWorkerResponse> {
  if (epoch !== cancelEpoch) {
    return Promise.reject(new OptimizeCancelledError());
  }
  return new Promise<OptimizeWorkerResponse>((resolve, reject) => {
    const id = nextJobId++;
    pendingTasks.set(id, { worker, resolve, reject });
    try {
      worker.postMessage(buildRequest(id));
    } catch (err) {
      pendingTasks.delete(id);
      reject(err instanceof Error ? err : new Error('Could not dispatch worker task.'));
    }
  });
}

function attachInitIfNeeded(
  worker: Worker,
  jobKey: number,
  parts: PartContour[],
  settings: MachineSettings,
): WorkerJobInit | undefined {
  if (workerJobKeyMap.get(worker) === jobKey) return undefined;
  workerJobKeyMap.set(worker, jobKey);
  return { jobKey, parts, settings };
}

function getLiveWorkers(targetCount: number): Worker[] {
  const workers: Worker[] = [];
  for (let i = 0; i < targetCount; i++) {
    const w = getOrCreatePoolWorker(i);
    if (w) workers.push(w);
  }
  return workers;
}

function assertNotCancelled(epoch: number) {
  if (epoch !== cancelEpoch) {
    throw new OptimizeCancelledError();
  }
}

export async function runOptimizeAsync(
  parts: PartContour[],
  settings: MachineSettings,
): Promise<OptimizeResult> {
  const primaryWorker = getOrCreatePoolWorker(0);
  if (!primaryWorker) {
    return runOnMainThreadDeferred(parts, settings);
  }

  const epoch = cancelEpoch;
  const preserveCustomRoutes = parts.some((part) =>
    Object.values(part.customTravelRoutes ?? {}).some((waypoints) => waypoints.length > 0),
  );
  let unlockedCount = 0;
  let totalVerts = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p.locked) unlockedCount++;
    totalVerts += p.localPoints.length;
    if (p.localHoles) {
      for (let h = 0; h < p.localHoles.length; h++) {
        totalVerts += p.localHoles[h].length;
      }
    }
  }

  const poolTarget = getPoolTargetSize();
  // Small / trivial / custom-route jobs avoid multi-worker orchestration overhead
  if (
    poolTarget < 2 ||
    parts.length === 0 ||
    preserveCustomRoutes ||
    unlockedCount === 0 ||
    (unlockedCount <= 2 && totalVerts < 400)
  ) {
    const resp = await sendWorkerTask(primaryWorker, epoch, (id) => ({
      id,
      type: 'optimize',
      parts,
      settings,
    }));
    if (!resp.result) {
      throw new Error('Optimization returned no result.');
    }
    return resp.result;
  }

  const workers = getLiveWorkers(poolTarget);
  if (workers.length < 2) {
    const resp = await sendWorkerTask(primaryWorker, epoch, (id) => ({
      id,
      type: 'optimize',
      parts,
      settings,
    }));
    if (!resp.result) {
      throw new Error('Optimization returned no result.');
    }
    return resp.result;
  }

  const t0 = performance.now();
  const jobKey = nextJobKey++;
  const lockedIds = new Set(parts.filter((p) => p.locked).map((p) => p.id));
  const seenRepackedRotSigs = new Set<string>();

  progressListener?.(0.05);

  // Wave 0: Plan packing strategy indices on Worker 0 and compute baseline stats on Worker 1 concurrently
  const planWorker = workers[0];
  const beforeWorker = workers[1];
  const initPromise = sendWorkerTask(planWorker, epoch, (id) => {
    const init = attachInitIfNeeded(planWorker, jobKey, parts, settings)!;
    return { id, type: 'init_plan', jobKey, init };
  });
  const beforeStatsPromise = sendWorkerTask(beforeWorker, epoch, (id) => ({
    id,
    type: 'eval_before',
    jobKey,
    init: attachInitIfNeeded(beforeWorker, jobKey, parts, settings),
  })).then((r) => r.beforeStats);

  const planResp = await initPromise;
  assertNotCancelled(epoch);

  const strategyIndices = planResp.strategyIndices ?? [];
  const maxPackedCandidates = settings.rotationMode === 'locked' ? 1 : 3;

  let bestPatches: PartLayoutPatch[];
  let bestScore: number;
  let pairsPromise: Promise<PartLayoutPatch[] | null> | null = null;

  if (strategyIndices.length === 0) {
    const varResp = await sendWorkerTask(planWorker, epoch, (id) => ({
      id,
      type: 'optimize_variant',
      jobKey,
      maxPackedCandidates,
      init: attachInitIfNeeded(planWorker, jobKey, parts, settings),
    }));
    assertNotCancelled(epoch);
    if (!varResp.variant) throw new Error('Variant optimization returned no result.');
    bestPatches = varResp.variant.patches;
    bestScore = varResp.variant.score;
  } else {
    // Wave 1: Distribute packing strategy passes round-robin across all pool workers
    const workerCountForPack = Math.min(workers.length, strategyIndices.length);
    const buckets: number[][] = Array.from({ length: workerCountForPack }, () => []);
    for (let i = 0; i < strategyIndices.length; i++) {
      buckets[i % workerCountForPack].push(strategyIndices[i]);
    }

    const packResponses = await Promise.all(
      buckets.map((bucketIndices, wIdx) => {
        const w = workers[wIdx];
        return sendWorkerTask(w, epoch, (id) => ({
          id,
          type: 'pack_strategies',
          jobKey,
          strategyIndices: bucketIndices,
          init: attachInitIfNeeded(w, jobKey, parts, settings),
        }));
      }),
    );
    assertNotCancelled(epoch);

    const allPasses: CompactPackingPassResult[] = [];
    for (let i = 0; i < packResponses.length; i++) {
      const pr = packResponses[i].passResults;
      if (pr) allPasses.push(...pr);
    }

    const candidatePatchSets = selectCandidatePatchLayouts(
      allPasses,
      maxPackedCandidates,
      isTopStartEdge(settings.startEdge),
    );
    progressListener?.(0.3);

    // Wave 2: Refine up to 3 candidate layouts in parallel across workers
    const refinedResponses = await Promise.all(
      candidatePatchSets.map((candidatePatches, idx) => {
        const w = workers[idx % workers.length];
        return sendWorkerTask(w, epoch, (id) => ({
          id,
          type: 'refine_candidate',
          jobKey,
          candidatePatches,
          init: attachInitIfNeeded(w, jobKey, parts, settings),
        }));
      }),
    );
    assertNotCancelled(epoch);

    const refinedList = refinedResponses.map((r) => {
      if (!r.refined) throw new Error('Candidate refinement returned no result.');
      return r.refined;
    });

    let bestRefined = refinedList[0];
    for (let i = 1; i < refinedList.length; i++) {
      if (refinedList[i].score + 1 < bestRefined.score) {
        bestRefined = refinedList[i];
      }
    }
    bestPatches = bestRefined.patches;
    bestScore = bestRefined.score;
    progressListener?.(0.45);

    // Re-pack once on winning rotated layout while concurrently computing pairs if useful
    if (bestRefined.rotatedPatches && bestRefined.rotSig) {
      seenRepackedRotSigs.add(bestRefined.rotSig);
      const repackWorker = workers[0];
      const pairWorker = workers[1];
      pairsPromise = sendWorkerTask(pairWorker, epoch, (id) => ({
        id,
        type: 'pack_pairs',
        jobKey,
        init: attachInitIfNeeded(pairWorker, jobKey, parts, settings),
      })).then((r) => r.pairedPatches ?? null);

      const repackResp = await sendWorkerTask(repackWorker, epoch, (id) => ({
        id,
        type: 'repack_refined',
        jobKey,
        rotatedPatches: bestRefined.rotatedPatches!,
        init: attachInitIfNeeded(repackWorker, jobKey, parts, settings),
      }));
      assertNotCancelled(epoch);

      if (repackResp.repacked && repackResp.repacked.score + 1 < bestScore) {
        bestPatches = repackResp.repacked.patches;
        bestScore = repackResp.repacked.score;
      }
    }
  }

  progressListener?.(0.6);

  // Wave 3: Run conditional 90°-aligned fallback, unmirrored fallback, and pairs packing concurrently
  const needOrtho =
    (settings.rotationMode === 'free' || settings.rotationMode === 'step15') &&
    bestPatches.some((p) => !lockedIds.has(p.id) && Math.round(p.transform.rotationDeg) % 90 !== 0);
  const needUnmirrored =
    settings.allowMirroring &&
    bestPatches.some((p) => !lockedIds.has(p.id) && p.transform.flipX !== p.transform.flipY);

  const seenRotSigsSnapshot = Array.from(seenRepackedRotSigs);
  let slotCursor = 0;
  const nextWorker = () => workers[slotCursor++ % workers.length];

  const orthoPromise = needOrtho
    ? (() => {
        const w = nextWorker();
        return sendWorkerTask(w, epoch, (id) => ({
          id,
          type: 'optimize_variant',
          jobKey,
          rotationModeOverride: 'step90',
          maxPackedCandidates: 1,
          maxPassesOverride: 2,
          seenRotSigs: seenRotSigsSnapshot,
          init: attachInitIfNeeded(w, jobKey, parts, settings),
        })).then((r) => r.variant ?? null);
      })()
    : Promise.resolve(null);

  const unmirroredPromise = needUnmirrored
    ? (() => {
        const w = nextWorker();
        return sendWorkerTask(w, epoch, (id) => ({
          id,
          type: 'optimize_variant',
          jobKey,
          allowMirroringOverride: false,
          maxPackedCandidates: 1,
          maxPassesOverride: 2,
          seenRotSigs: seenRotSigsSnapshot,
          init: attachInitIfNeeded(w, jobKey, parts, settings),
        })).then((r) => r.variant ?? null);
      })()
    : Promise.resolve(null);

  if (!pairsPromise) {
    const pw = nextWorker();
    pairsPromise = sendWorkerTask(pw, epoch, (id) => ({
      id,
      type: 'pack_pairs',
      jobKey,
      init: attachInitIfNeeded(pw, jobKey, parts, settings),
    })).then((r) => r.pairedPatches ?? null);
  }

  const [orthoRes, unmirroredRes, pairedPatches, precomputedBeforeStats] = await Promise.all([
    orthoPromise,
    unmirroredPromise,
    pairsPromise,
    beforeStatsPromise,
  ]);
  assertNotCancelled(epoch);

  if (orthoRes && orthoRes.score + 1 < bestScore) {
    bestPatches = orthoRes.patches;
    bestScore = orthoRes.score;
  }
  if (unmirroredRes && unmirroredRes.score + 1 < bestScore) {
    bestPatches = unmirroredRes.patches;
    bestScore = unmirroredRes.score;
  }

  progressListener?.(0.9);

  // Wave 4: Finalize pairs arbitration, validity fallback, and OptimizationSummary on Worker 0
  const finalResp = await sendWorkerTask(planWorker, epoch, (id) => ({
    id,
    type: 'finalize_optimize',
    jobKey,
    bestPatches,
    bestScore,
    pairedPatches,
    precomputedBeforeStats,
    elapsedOffsetMs: performance.now() - t0,
    init: attachInitIfNeeded(planWorker, jobKey, parts, settings),
  }));
  assertNotCancelled(epoch);

  if (!finalResp.result) {
    throw new Error('Optimization finalization returned no result.');
  }
  progressListener?.(0.98);
  return finalResp.result;
}
