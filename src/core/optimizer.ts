import type { MachineSettings, OptimizationSummary, PartContour } from '../types/cad';
import { packUnlockedParts } from './optimizerNesting';
import {
  optimizeSequenceOrder,
  refinePartRotationsForBridges,
  toolpathRoutingCost,
} from './optimizerOrdering';
import { computeToolpath, getStartAnchor } from './optimizerPath';
import { validateLayoutAndToolpath } from './optimizerValidation';

export { computeToolpath, getStartAnchor, packUnlockedParts, validateLayoutAndToolpath };

/**
 * Full automatic corner-to-corner optimization pipeline:
 * 1) Rotate & pack unlocked parts onto bed cleanly with clearance
 * 2) Reorder cut sequence via Nearest-Neighbor + 2-opt to minimize bridges and eliminate crossings
 * 3) Refine individual part rotations/mirroring with real routed bridge verification
 * 4) Re-optimize cut sequence for the final orientations and keep the shortest valid path
 */
export function autoOptimizeParts(
  parts: PartContour[],
  settings: MachineSettings,
): { parts: PartContour[]; summary: OptimizationSummary } {
  const t0 = performance.now();
  const beforeTp = computeToolpath(parts, settings);
  const beforeVal = validateLayoutAndToolpath(parts, beforeTp, settings);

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

  const preserveCustomRoutes = parts.some((part) =>
    Object.values(part.customTravelRoutes ?? {}).some((waypoints) => waypoints.length > 0),
  );

  const optimizeVariant = (varSettings: MachineSettings): PartContour[] => {
    if (preserveCustomRoutes) {
      return [...parts]
        .sort((a, b) => a.order - b.order)
        .map((part, order) => ({ ...part, transform: { ...part.transform }, order }));
    }
    const p = packUnlockedParts(parts, varSettings);
    const ro = optimizeSequenceOrder(p, varSettings, false);
    const rotated = refinePartRotationsForBridges(ro, varSettings);
    const changed = rotated.some(
      (part, i) =>
        Math.abs(part.transform.rotationDeg - ro[i].transform.rotationDeg) > 0.5 ||
        part.transform.flipX !== ro[i].transform.flipX,
    );
    if (!changed) return ro;
    const rf = optimizeSequenceOrder(rotated, varSettings, true);
    const roTp = computeToolpath(ro, varSettings);
    const rfTp = computeToolpath(rf, varSettings);
    return toolpathRoutingCost(roTp, varSettings) + 1 < toolpathRoutingCost(rfTp, varSettings) ? ro : rf;
  };

  let finalParts = optimizeVariant(settings);
  let afterTp = computeToolpath(finalParts, settings);

  // Only check 90°-aligned orientations if free/15° rotation actually tilted any unlocked part off-axis
  if (
    (settings.rotationMode === 'free' || settings.rotationMode === 'step15') &&
    finalParts.some((p) => !p.locked && Math.round(p.transform.rotationDeg) % 90 !== 0)
  ) {
    const orthoCandidate = optimizeVariant({ ...settings, rotationMode: 'step90' });
    const orthoTp = computeToolpath(orthoCandidate, settings);
    if (toolpathRoutingCost(orthoTp, settings) + 1 < toolpathRoutingCost(afterTp, settings)) {
      finalParts = orthoCandidate;
      afterTp = orthoTp;
    }
  }

  // Only check unmirrored fallback if mirroring actually flipped at least one part
  if (settings.allowMirroring && finalParts.some((p) => p.transform.flipX)) {
    const unmirroredCandidate = optimizeVariant({ ...settings, allowMirroring: false });
    const unmirroredTp = computeToolpath(unmirroredCandidate, settings);
    if (toolpathRoutingCost(unmirroredTp, settings) + 1 < toolpathRoutingCost(afterTp, settings)) {
      finalParts = unmirroredCandidate;
      afterTp = unmirroredTp;
    }
  }

  let afterVal = validateLayoutAndToolpath(finalParts, afterTp, settings);
  if (
    beforeVal.outOfBoundsPartIds.length === 0 &&
    beforeVal.overlappingPairs.length === 0 &&
    (afterVal.outOfBoundsPartIds.length > 0 || afterVal.overlappingPairs.length > 0)
  ) {
    // Repacking couldn't fit an already-valid tight layout; optimize sequence & safe rotations in-place instead
    const inPlaceOrder = optimizeSequenceOrder(parts, settings, true);
    const inPlaceRot = refinePartRotationsForBridges(inPlaceOrder, settings);
    finalParts = optimizeSequenceOrder(inPlaceRot, settings, true);
    afterTp = computeToolpath(finalParts, settings);
    afterVal = validateLayoutAndToolpath(finalParts, afterTp, settings);
  }

  return {
    parts: finalParts,
    summary: {
      beforeBridgeMm: beforeTp.bridgeLengthMm + beforeTp.leadInLengthMm + beforeTp.returnLengthMm,
      afterBridgeMm: afterTp.bridgeLengthMm + afterTp.leadInLengthMm + afterTp.returnLengthMm,
      beforeTotalMm: beforeTp.totalLengthMm,
      afterTotalMm: afterTp.totalLengthMm,
      beforeSharpCount: beforeTp.sharpEntryCount,
      afterSharpCount: afterTp.sharpEntryCount,
      beforeCrossings: beforeVal.bridgeCrossings.length,
      afterCrossings: afterVal.bridgeCrossings.length,
      totalParts: finalParts.length,
      elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
    },
  };
}
