import type {
  ComputedToolpath,
  MachineSettings,
  OptimizationSummary,
  PartContour,
  PartTransform,
} from '../types/cad';
import {
  packUnlockedCandidateLayouts,
  packUnlockedParts,
  type PackingScore,
} from './optimizerNesting';
import {
  computeGravityBalancePenalty,
  optimizeSequenceOrder,
  optimizeSequenceOrderWithToolpath,
  refinePartRotationsForBridges,
} from './optimizerOrdering';
import { packAsPairs } from './pairing';
import { computeRemnantMetrics, normalizeAngleDeg } from './geometry';
import { computeToolpath, getStartAnchor } from './optimizerPath';
import { validateLayoutAndToolpath } from './optimizerValidation';

export { computeToolpath, getStartAnchor, packUnlockedParts, validateLayoutAndToolpath };

export interface PartLayoutPatch {
  id: string;
  order: number;
  transform: PartTransform;
}

export interface CompactPackingPassResult {
  strategyIndex: number;
  patches: PartLayoutPatch[];
  score: PackingScore;
  sig: string;
}

export interface RefinedCandidatePatchResult {
  patches: PartLayoutPatch[];
  score: number;
  rotatedPatches: PartLayoutPatch[] | null;
  rotSig: string | null;
}

export interface VariantPatchResult {
  patches: PartLayoutPatch[];
  score: number;
  rotSig: string | null;
}

export interface BeforeStatsResult {
  beforeBridgeMm: number;
  beforeTotalMm: number;
  beforeSharpCount: number;
  beforeCrossings: number;
  beforeValidLayout: boolean;
  beforeAvgMomentMm: number;
  beforeMaxMomentMm: number;
}

export function extractLayoutPatches(parts: PartContour[]): PartLayoutPatch[] {
  return parts.map((p) => ({
    id: p.id,
    order: p.order,
    transform: { ...p.transform },
  }));
}

export function applyLayoutPatches(
  baseParts: PartContour[],
  patches: PartLayoutPatch[],
): PartContour[] {
  const byId = new Map<string, PartLayoutPatch>();
  for (let i = 0; i < patches.length; i++) {
    byId.set(patches[i].id, patches[i]);
  }
  return baseParts.map((p) => {
    const patch = byId.get(p.id);
    if (!patch) return { ...p, transform: { ...p.transform } };
    return {
      ...p,
      order: patch.order,
      transform: { ...patch.transform },
    };
  });
}

export function hasCustomTravelRoutes(parts: PartContour[]): boolean {
  return parts.some((part) =>
    Object.values(part.customTravelRoutes ?? {}).some((waypoints) => waypoints.length > 0),
  );
}

/**
 * When mirroring is disabled, return unlocked parts to canonical unmirrored orientation
 * so disabling "Allow part mirroring" undoes prior mirrored optimization runs (even on copies).
 */
export function normalizeUnmirroredParts(
  list: PartContour[],
  allowMirroring: boolean,
): PartContour[] {
  return list.map((part) => {
    if (part.locked || allowMirroring) {
      return { ...part, transform: { ...part.transform } };
    }
    const isDoubleFlipped = part.transform.flipX && part.transform.flipY;
    return {
      ...part,
      transform: {
        ...part.transform,
        rotationDeg: isDoubleFlipped
          ? normalizeAngleDeg(part.transform.rotationDeg + 180)
          : part.transform.rotationDeg,
        flipX: false,
        flipY: false,
      },
    };
  });
}

function buildRotationSignature(parts: PartContour[]): string {
  return [...parts]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((p) => `${p.id}:${Math.round(p.transform.rotationDeg)}:${p.transform.flipX ? 1 : 0}`)
    .join('|');
}

/**
 * Combined objective aligned to the 6-tier ThermoPath priority order:
 * 1) Geometric accuracy & hard feasibility
 * 2) Placement & orientation
 * 3) Gravitational moment minimization (|Cx - Px| across upper half)
 * 4) Preserving the contiguous rectangular remnant on the configured side & min width
 * 5) Safe cutting sequence
 * 6) Total cutting & traverse path length
 */
export function scoreOptimizedLayout(
  parts: PartContour[],
  tp: ComputedToolpath,
  settings: MachineSettings,
  val = validateLayoutAndToolpath(parts, tp, settings),
): number {
  const remnant = computeRemnantMetrics(parts, settings);
  const hardPenalty =
    val.outOfBoundsPartIds.length * 500_000 +
    val.overlappingPairs.length * 500_000 +
    val.unroutedTravelCount * 1_000_000 +
    val.bridgeCrossings.length * 60_000 +
    val.cutPathClearanceIssues.length * 60_000 +
    val.upperPartFirstViolations.length * 100_000 +
    val.uncompletedPartWirePassViolations.length * 100_000 +
    val.topFinishViolations.length * 80_000;

  const remnantShortfallPenalty =
    settings.minRemnantWidthMm > 0 && remnant.remnantWidthMm < settings.minRemnantWidthMm
      ? (settings.minRemnantWidthMm - remnant.remnantWidthMm) * 2_000
      : 0;

  const smoothPenalty = Math.max(0, parts.length - tp.sharpEntryCount) * 8_000;
  const gravityWeight = parts.length === 1 ? 12.0 : 3.5;
  const gravityCost = settings.balanceGravityRotation
    ? computeGravityBalancePenalty(tp) * gravityWeight
    : 0;

  return (
    hardPenalty +
    remnantShortfallPenalty +
    gravityCost +
    smoothPenalty +
    remnant.usedStripWidthMm * 18.0 +
    tp.totalLengthMm
  );
}

export function evaluateBeforeStats(
  parts: PartContour[],
  settings: MachineSettings,
): BeforeStatsResult {
  const beforeTp = computeToolpath(parts, settings);
  const beforeVal = validateLayoutAndToolpath(parts, beforeTp, settings);
  return {
    beforeBridgeMm: beforeTp.bridgeLengthMm + beforeTp.leadInLengthMm + beforeTp.returnLengthMm,
    beforeTotalMm: beforeTp.totalLengthMm,
    beforeSharpCount: beforeTp.sharpEntryCount,
    beforeCrossings: beforeVal.bridgeCrossings.length,
    beforeValidLayout:
      beforeVal.outOfBoundsPartIds.length === 0 && beforeVal.overlappingPairs.length === 0,
    beforeAvgMomentMm: beforeTp.avgMomentArmXMm,
    beforeMaxMomentMm: beforeTp.maxMomentArmXMm,
  };
}

export function refineCandidateLayout(
  cand: PartContour[],
  varSettings: MachineSettings,
): {
  parts: PartContour[];
  tp: ComputedToolpath;
  score: number;
  rotatedForRepack: PartContour[] | null;
  rotSig: string | null;
} {
  const roRes = optimizeSequenceOrderWithToolpath(cand, varSettings, true);
  const ro = roRes.parts;
  const roTp = roRes.toolpath ?? computeToolpath(ro, varSettings);
  let bestParts = ro;
  let bestTp = roTp;
  let bestScore = scoreOptimizedLayout(ro, roTp, varSettings);

  const rotated = refinePartRotationsForBridges(ro, varSettings);
  const changed = rotated.some(
    (part, i) =>
      Math.abs(part.transform.rotationDeg - ro[i].transform.rotationDeg) > 0.5 ||
      part.transform.flipX !== ro[i].transform.flipX ||
      part.transform.flipY !== ro[i].transform.flipY,
  );
  if (!changed) {
    return {
      parts: bestParts,
      tp: bestTp,
      score: bestScore,
      rotatedForRepack: null,
      rotSig: null,
    };
  }

  const rfRes = optimizeSequenceOrderWithToolpath(rotated, varSettings, true);
  const rf = rfRes.parts;
  const rfTp = rfRes.toolpath ?? computeToolpath(rf, varSettings);
  const rfScore = scoreOptimizedLayout(rf, rfTp, varSettings);
  if (rfScore + 1 < bestScore) {
    bestParts = rf;
    bestTp = rfTp;
    bestScore = rfScore;
  }

  const rotatedForRepack =
    varSettings.rotationMode !== 'locked' && cand.some((p) => !p.locked) ? rotated : null;

  return {
    parts: bestParts,
    tp: bestTp,
    score: bestScore,
    rotatedForRepack,
    rotSig: rotatedForRepack ? buildRotationSignature(rotatedForRepack) : null,
  };
}

export function repackRotatedCandidate(
  rotatedParts: PartContour[],
  varSettings: MachineSettings,
): { parts: PartContour[]; tp: ComputedToolpath; score: number } {
  const repacked = packUnlockedParts(rotatedParts, {
    ...varSettings,
    rotationMode: 'locked',
  });
  const repackedRes = optimizeSequenceOrderWithToolpath(repacked, varSettings, true);
  const repackedSeq = repackedRes.parts;
  const repackedTp = repackedRes.toolpath ?? computeToolpath(repackedSeq, varSettings);
  const repackedScore = scoreOptimizedLayout(repackedSeq, repackedTp, varSettings);
  return { parts: repackedSeq, tp: repackedTp, score: repackedScore };
}

export function optimizeVariantLayout(
  baseParts: PartContour[],
  varSettings: MachineSettings,
  maxPackedCandidates = 3,
  maxPassesOverride?: number,
  seenRepackedRotSigs?: Set<string>,
  preserveCustomRoutes = false,
): { parts: PartContour[]; tp: ComputedToolpath; score: number; rotSig: string | null } {
  const variantInput = normalizeUnmirroredParts(baseParts, varSettings.allowMirroring);
  if (preserveCustomRoutes) {
    const kept = [...variantInput]
      .sort((a, b) => a.order - b.order)
      .map((part, order) => ({ ...part, transform: { ...part.transform }, order }));
    const keptTp = computeToolpath(kept, varSettings);
    return {
      parts: kept,
      tp: keptTp,
      score: scoreOptimizedLayout(kept, keptTp, varSettings),
      rotSig: null,
    };
  }

  const packedCandidates = packUnlockedCandidateLayouts(
    variantInput,
    varSettings,
    varSettings.rotationMode === 'locked' ? 1 : maxPackedCandidates,
    maxPassesOverride,
  );
  let best = refineCandidateLayout(packedCandidates[0], varSettings);
  for (let i = 1; i < packedCandidates.length; i++) {
    const candResult = refineCandidateLayout(packedCandidates[i], varSettings);
    if (candResult.score + 1 < best.score) {
      best = candResult;
    }
  }

  let usedRotSig: string | null = null;
  if (best.rotatedForRepack && best.rotSig) {
    if (!seenRepackedRotSigs || !seenRepackedRotSigs.has(best.rotSig)) {
      seenRepackedRotSigs?.add(best.rotSig);
      usedRotSig = best.rotSig;
      const repacked = repackRotatedCandidate(best.rotatedForRepack, varSettings);
      if (repacked.score + 1 < best.score) {
        best = {
          ...best,
          parts: repacked.parts,
          tp: repacked.tp,
          score: repacked.score,
        };
      }
    }
  }

  return { parts: best.parts, tp: best.tp, score: best.score, rotSig: usedRotSig };
}

export function evaluatePairsPatches(
  baseParts: PartContour[],
  settings: MachineSettings,
): PartLayoutPatch[] | null {
  const paired = packAsPairs(baseParts, settings);
  if (!paired) return null;
  const candidate = optimizeSequenceOrder(paired, settings, true);
  return extractLayoutPatches(candidate);
}

export function finalizeOptimizationResult(
  parts: PartContour[],
  baseParts: PartContour[],
  bestPartsInput: PartContour[],
  bestScoreInput: number,
  pairedCandidateParts: PartContour[] | null,
  settings: MachineSettings,
  t0: number,
  precomputedBeforeStats?: BeforeStatsResult,
): { parts: PartContour[]; summary: OptimizationSummary } {
  const beforeStats = precomputedBeforeStats ?? evaluateBeforeStats(parts, settings);
  let bestParts = bestPartsInput;
  let bestTp = computeToolpath(bestParts, settings);
  let bestScore = bestScoreInput;

  if (pairedCandidateParts) {
    const candidateTp = computeToolpath(pairedCandidateParts, settings);
    const next = validateLayoutAndToolpath(pairedCandidateParts, candidateTp, settings);
    const current = validateLayoutAndToolpath(bestParts, bestTp, settings);
    const candidateScore = scoreOptimizedLayout(pairedCandidateParts, candidateTp, settings, next);
    const fewerOut = next.outOfBoundsPartIds.length < current.outOfBoundsPartIds.length;
    if (
      (fewerOut || candidateScore + 1 < bestScore) &&
      next.overlappingPairs.length === 0 &&
      next.bridgeCrossings.length <= current.bridgeCrossings.length &&
      next.cutPathClearanceIssues.length <= current.cutPathClearanceIssues.length &&
      next.uncompletedPartWirePassViolations.length <= current.uncompletedPartWirePassViolations.length &&
      next.unroutedTravelCount <= current.unroutedTravelCount
    ) {
      bestParts = pairedCandidateParts;
      bestTp = candidateTp;
      bestScore = candidateScore;
    }
  }

  let finalParts = bestParts;
  let afterTp = bestTp;
  let afterVal = validateLayoutAndToolpath(finalParts, afterTp, settings);
  if (
    beforeStats.beforeValidLayout &&
    (afterVal.outOfBoundsPartIds.length > 0 || afterVal.overlappingPairs.length > 0)
  ) {
    // Repacking couldn't fit an already-valid tight layout; optimize sequence & safe rotations in-place instead
    const inPlaceOrder = optimizeSequenceOrder(baseParts, settings, true);
    const inPlaceRot = refinePartRotationsForBridges(inPlaceOrder, settings);
    finalParts = optimizeSequenceOrder(inPlaceRot, settings, true);
    afterTp = computeToolpath(finalParts, settings);
    afterVal = validateLayoutAndToolpath(finalParts, afterTp, settings);
  }

  return {
    parts: finalParts,
    summary: {
      beforeBridgeMm: beforeStats.beforeBridgeMm,
      afterBridgeMm: afterTp.bridgeLengthMm + afterTp.leadInLengthMm + afterTp.returnLengthMm,
      beforeTotalMm: beforeStats.beforeTotalMm,
      afterTotalMm: afterTp.totalLengthMm,
      beforeSharpCount: beforeStats.beforeSharpCount,
      afterSharpCount: afterTp.sharpEntryCount,
      beforeCrossings: beforeStats.beforeCrossings,
      afterCrossings: afterVal.bridgeCrossings.length,
      totalParts: finalParts.length,
      elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
      beforeAvgMomentMm: beforeStats.beforeAvgMomentMm,
      afterAvgMomentMm: afterTp.avgMomentArmXMm,
      beforeMaxMomentMm: beforeStats.beforeMaxMomentMm,
      afterMaxMomentMm: afterTp.maxMomentArmXMm,
    },
  };
}

/**
 * Full automatic corner-to-corner optimization pipeline:
 * 1) Generate diverse packed candidate layouts onto the bed with clearance
 * 2) Reorder cut sequence via Nearest-Neighbor + 2-opt to minimize bridges and eliminate crossings
 * 3) Refine individual part rotations/mirroring, then re-pack once if parts rotated to unlock tighter pockets
 * 4) Compare across candidates (including 90°-aligned, unmirrored, and paired) by quality, speed, and material saving
 */
export function autoOptimizeParts(
  parts: PartContour[],
  settings: MachineSettings,
  onProgress: (fraction: number) => void = () => {},
): { parts: PartContour[]; summary: OptimizationSummary } {
  const t0 = performance.now();

  if (parts.length === 0) {
    return {
      parts,
      summary: {
        beforeBridgeMm: 0,
        afterBridgeMm: 0,
        beforeTotalMm: 0,
        afterTotalMm: 0,
        beforeSharpCount: 0,
        afterSharpCount: 0,
        beforeCrossings: 0,
        afterCrossings: 0,
        totalParts: 0,
        elapsedMs: 0,
      },
    };
  }

  const preserveCustomRoutes = hasCustomTravelRoutes(parts);
  const baseParts = normalizeUnmirroredParts(parts, settings.allowMirroring);
  const seenRepackedRotSigs = new Set<string>();

  onProgress(0.05);
  let bestResult = optimizeVariantLayout(
    baseParts,
    settings,
    3,
    undefined,
    seenRepackedRotSigs,
    preserveCustomRoutes,
  );
  onProgress(0.45);

  // Only check 90°-aligned orientations if free/15° rotation actually tilted any unlocked part off-axis
  if (
    (settings.rotationMode === 'free' || settings.rotationMode === 'step15') &&
    bestResult.parts.some((p) => !p.locked && Math.round(p.transform.rotationDeg) % 90 !== 0)
  ) {
    const orthoCandidate = optimizeVariantLayout(
      baseParts,
      { ...settings, rotationMode: 'step90' },
      1,
      2,
      seenRepackedRotSigs,
      preserveCustomRoutes,
    );
    if (orthoCandidate.score + 1 < bestResult.score) {
      bestResult = orthoCandidate;
    }
  }

  onProgress(0.65);
  // Only check unmirrored fallback if mirroring actually flipped at least one unlocked part
  if (
    settings.allowMirroring &&
    bestResult.parts.some((p) => !p.locked && p.transform.flipX !== p.transform.flipY)
  ) {
    const unmirroredCandidate = optimizeVariantLayout(
      baseParts,
      { ...settings, allowMirroring: false },
      1,
      2,
      seenRepackedRotSigs,
      preserveCustomRoutes,
    );
    if (unmirroredCandidate.score + 1 < bestResult.score) {
      bestResult = unmirroredCandidate;
    }
  }

  onProgress(0.8);
  const pairedPatches = preserveCustomRoutes ? null : evaluatePairsPatches(baseParts, settings);
  const pairedParts = pairedPatches ? applyLayoutPatches(baseParts, pairedPatches) : null;
  onProgress(0.95);

  return finalizeOptimizationResult(
    parts,
    baseParts,
    bestResult.parts,
    bestResult.score,
    pairedParts,
    settings,
    t0,
  );
}
