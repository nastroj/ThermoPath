import type {
  ComputedToolpath,
  MachineSettings,
  PartContour,
  PartTransform,
  Point2D,
} from '../types/cad';
import {
  dist,
  getBoundingBox,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPolygonInBed,
  normalizeAngleDeg,
  normalizeVec,
  polygonsOverlapOrTooClose,
  segmentCrossesPolygonInterior,
  transformPoint,
  bboxesOverlap,
} from './geometry';
import { simplifyLoop } from './optimizerNesting';
import {
  TOP_FINISH_TOLERANCE_MM,
  chooseBestHoleFirstEntry,
  chooseBestSingleCorner,
  computeToolpath,
  getStartAnchor,
} from './optimizerPath';

/** Fast bridge-crossing count without redundant all-pairs part overlap checks */
function countBridgeCrossingsFast(
  parts: PartContour[],
  toolpath: ComputedToolpath,
): number {
  const polys = parts.map((p) => {
    const pts = simplifyLoop(getWorldPoints(p), 20);
    return { pts, bb: getBoundingBox(pts) };
  });
  let count = 0;
  for (const seg of toolpath.segments) {
    if (seg.kind !== 'bridge' && seg.kind !== 'lead_in' && seg.kind !== 'return') continue;
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      for (const item of polys) {
        if (segmentCrossesPolygonInterior(a, b, item.pts, item.bb)) {
          count++;
        }
      }
    }
  }
  return count;
}

/**
 * Estimates rotational tipping/cantilever torque around each part's final breakout point.
 * Ideal angles hang the Center of Gravity vertically below the closing cut point (dx ≈ 0, cog.y < finish.y).
 */
export function computeGravityBalancePenalty(toolpath: ComputedToolpath): number {
  let penalty = 0;
  for (const report of toolpath.partReports) {
    const finishPt = report.entryPoint;
    const cog = report.centerOfGravity;
    const dx = Math.abs(cog.x - finishPt.x);
    const overhangY = Math.max(0, cog.y - finishPt.y);
    penalty += dx * 3.2 + overhangY * 5.0;
  }
  return penalty;
}

export function toolpathRoutingCost(toolpath: ComputedToolpath, settings?: MachineSettings): number {
  return (
    toolpath.totalLengthMm +
    (settings?.balanceGravityRotation ? computeGravityBalancePenalty(toolpath) : 0) +
    toolpath.unroutedTravelCount * 1_000_000_000
  );
}

function getCandidateAngles(settings: MachineSettings, currentDeg: number): number[] {
  if (settings.rotationMode === 'locked') return [currentDeg];
  if (settings.rotationMode === 'step90') return [0, 90, 180, 270];
  if (settings.rotationMode === 'step15') {
    const out: number[] = [];
    for (let a = 0; a < 360; a += 15) out.push(a);
    return out;
  }
  // Free mode: crisp 45° sweep + current angle + exact corner-facing alignment angles added per part
  return [currentDeg, 0, 45, 90, 135, 180, 225, 270, 315];
}

/** Rotate a part so that a specific corner's outward normal faces `targetAngleRad` */
function rotationForCornerFacing(
  part: PartContour,
  cornerNormal: Point2D,
  targetDir: Point2D,
): number {
  const fx = part.transform.flipX ? -cornerNormal.x : cornerNormal.x;
  const fy = part.transform.flipY ? -cornerNormal.y : cornerNormal.y;
  const currentAngle = Math.atan2(fy, fx);
  const targetAngle = Math.atan2(targetDir.y, targetDir.x);
  return normalizeAngleDeg(((targetAngle - currentAngle) * 180) / Math.PI);
}

/** Nearest-neighbor + 2-opt swap ordering across part sequence with hard upper-part-first precedence */
export function optimizeSequenceOrder(
  parts: PartContour[],
  settings: MachineSettings,
  refineWithExact = true,
): PartContour[] {
  if (parts.length <= 1) return parts.map((p, i) => ({ ...p, order: i }));

  const hasUpperPartViolation = (seq: PartContour[]) => {
    for (let i = 0; i < seq.length; i++) {
      const bbA = getBoundingBox(getWorldPoints(seq[i]));
      for (let j = i + 1; j < seq.length; j++) {
        const bbB = getBoundingBox(getWorldPoints(seq[j]));
        if (bbB.maxY > bbA.maxY + 1.5) return true;
      }
    }
    return false;
  };

  const remaining = [...parts];
  const anchor = getStartAnchor(settings.startEdge, settings.bedWidth, settings.bedHeight);
  const ordered: PartContour[] = [];
  const getEntryPoint = (part: PartContour, from: Point2D) => {
    const worldPoints = getWorldPoints(part);
    const holes = getWorldHoles(part);
    if (holes.length === 1) {
      const result = chooseBestHoleFirstEntry(
        part,
        worldPoints,
        holes,
        from,
        null,
        settings.respectPinnedCorners,
      );
      return result.customOuterPt ?? worldPoints[result.choice.entryIdx];
    }
    const choice = chooseBestSingleCorner(
      part,
      worldPoints,
      from,
      null,
      settings.respectPinnedCorners,
    );
    return worldPoints[choice.entryIdx];
  };

  const maxYById = new Map(parts.map((p) => [p.id, getBoundingBox(getWorldPoints(p)).maxY]));
  let currentPt = anchor;
  while (remaining.length > 0) {
    // Hard top-down frontier: only pick from parts within 1.5 mm of the highest remaining part
    let maxRemY = -Infinity;
    for (const p of remaining) {
      const my = maxYById.get(p.id) ?? -Infinity;
      if (my > maxRemY) maxRemY = my;
    }
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const my = maxYById.get(remaining[i].id) ?? -Infinity;
      if (my < maxRemY - TOP_FINISH_TOLERANCE_MM) continue;
      const entryPt = getEntryPoint(remaining[i], currentPt);
      const d = dist(currentPt, entryPt);
      if (d < bestScore) {
        bestScore = d;
        bestIdx = i;
      }
    }
    const next = remaining.splice(bestIdx, 1)[0];
    ordered.push(next);
    currentPt = getEntryPoint(next, currentPt);
  }

  const scoreOrderFast = (seq: PartContour[]) => {
    if (hasUpperPartViolation(seq)) return Infinity;
    const withOrd = seq.map((p, idx) => ({ ...p, order: idx }));
    const tp = computeToolpath(withOrd, settings, false);
    const crossCount = countBridgeCrossingsFast(withOrd, tp);
    return tp.bridgeLengthMm + tp.leadInLengthMm + tp.returnLengthMm + crossCount * 140;
  };

  let bestSeq = ordered;
  if (hasUpperPartViolation(bestSeq)) {
    bestSeq = [...parts].sort((a, b) => {
      const bbA = getBoundingBox(getWorldPoints(a));
      const bbB = getBoundingBox(getWorldPoints(b));
      return bbB.maxY - bbA.maxY || bbA.minX - bbB.minX;
    });
  }

  let bestCost = scoreOrderFast(bestSeq);
  let improved = true;
  let passes = 0;
  const maxOrderPasses = parts.length <= 8 ? 3 : 2;
  while (improved && passes < maxOrderPasses) {
    improved = false;
    passes++;
    for (let i = 0; i < bestSeq.length - 1; i++) {
      for (let j = i + 1; j < bestSeq.length; j++) {
        const candidate = [
          ...bestSeq.slice(0, i),
          ...bestSeq.slice(i, j + 1).reverse(),
          ...bestSeq.slice(j + 1),
        ];
        if (hasUpperPartViolation(candidate)) continue;
        const cost = scoreOrderFast(candidate);
        if (cost + 0.5 < bestCost) {
          bestCost = cost;
          bestSeq = candidate;
          improved = true;
        }
      }
    }
  }

  const withOrder = (seq: PartContour[]) => seq.map((part, index) => ({ ...part, order: index }));

  if (!refineWithExact || bestSeq.every((part, idx) => part.id === ordered[idx].id)) {
    return withOrder(bestSeq);
  }

  const exactCostCache = new Map<string, number>();
  const scoreOrderExact = (seq: PartContour[]) => {
    if (hasUpperPartViolation(seq)) return Infinity;
    const key = seq.map((part) => part.id).join('|');
    const cached = exactCostCache.get(key);
    if (cached !== undefined) return cached;
    const cost = toolpathRoutingCost(computeToolpath(withOrder(seq), settings, true), settings);
    exactCostCache.set(key, cost);
    return cost;
  };

  const nnCost = scoreOrderExact(ordered);
  const optCost = scoreOrderExact(bestSeq);
  return optCost < nnCost ? withOrder(bestSeq) : withOrder(ordered);
}

/** Rotate unlocked parts in-place to align sharp entry corners straight toward incoming/outgoing bridge vectors */
export function refinePartRotationsForBridges(
  parts: PartContour[],
  settings: MachineSettings,
): PartContour[] {
  const working = parts.map((p) => {
    const t = { ...p.transform };
    if (!p.locked) {
      if (!settings.allowMirroring) {
        if (t.flipX && t.flipY) {
          t.rotationDeg = normalizeAngleDeg(t.rotationDeg + 180);
        }
        t.flipX = false;
        t.flipY = false;
      } else if (t.flipY) {
        t.flipY = false;
        t.flipX = !t.flipX;
        t.rotationDeg = normalizeAngleDeg(t.rotationDeg + 180);
      }
    }
    return { ...p, transform: t };
  });
  if (settings.rotationMode === 'locked' && !settings.allowMirroring) return working;

  const gap = Math.max(1.5, settings.clearanceMm * 0.9);

  const evalGlobalCost = (list: PartContour[], useDetours: boolean) => {
    const tp = computeToolpath(list, settings, useDetours);
    const crossCount = useDetours ? 0 : countBridgeCrossingsFast(list, tp);
    const smoothPenalty = (list.length - tp.sharpEntryCount) * 180;
    // Account for single-hole slit cutting length (in + out) so asymmetric parts like Letter A
    // rotate their shorter-slit corner toward the incoming bridge instead of cutting long diagonal slits!
    let slitCost = 0;
    for (const report of tp.partReports) {
      const part = list.find((p) => p.id === report.partId);
      if (!part || !part.localHoles || part.localHoles.length !== 1) continue;
      const hole = getWorldHoles(part)[0];
      if (!hole || hole.length === 0) continue;
      const entryPt = report.entryPoint;
      let minD = Infinity;
      for (const hv of hole) {
        const d = dist(entryPt, hv);
        if (d < minD) minD = d;
      }
      slitCost += minD * 2.0;
    }
    const gravityCost = settings.balanceGravityRotation ? computeGravityBalancePenalty(tp) : 0;
    return (
      tp.bridgeLengthMm +
      tp.leadInLengthMm +
      tp.returnLengthMm +
      slitCost +
      gravityCost +
      crossCount * 140 +
      smoothPenalty +
      tp.unroutedTravelCount * 1_000_000_000
    );
  };

  let currentBestCost = evalGlobalCost(working, false);

  const passLimit = settings.allowMirroring || working.length > 5 ? 1 : 2;
  for (let pass = 0; pass < passLimit; pass++) {
    for (let idx = 0; idx < working.length; idx++) {
      const part = working[idx];
      if (part.locked) continue;

      // Skip rotation sweep on nearly circular parts with zero sharp corners
      const lbb = getBoundingBox(part.localPoints);
      if (part.corners.length === 0 && Math.abs(lbb.width - lbb.height) < Math.min(lbb.width, lbb.height) * 0.08) {
        continue;
      }

      const originalX = part.transform.x;
      const originalY = part.transform.y;
      const originalAngle = part.transform.rotationDeg;
      const originalFlipX = part.transform.flipX;
      const baseAngles = getCandidateAngles(settings, originalAngle);
      const flipOptions = settings.allowMirroring ? [false, true] : [originalFlipX];

      let bestX = originalX;
      let bestY = originalY;
      let bestAngle = originalAngle;
      let bestFlipX = originalFlipX;
      let bestCost = currentBestCost;

      const others = working
        .filter((o) => o.id !== part.id)
        .map((o) => {
          const pts = getWorldPoints(o);
          return { pts, bb: getBoundingBox(pts) };
        });

      const prevPt =
        idx === 0
          ? getStartAnchor(settings.startEdge, settings.bedWidth, settings.bedHeight, { x: originalX, y: originalY })
          : { x: working[idx - 1].transform.x, y: working[idx - 1].transform.y };
      const nextPt =
        idx < working.length - 1
          ? { x: working[idx + 1].transform.x, y: working[idx + 1].transform.y }
          : settings.returnToStart
            ? getStartAnchor(settings.startEdge, settings.bedWidth, settings.bedHeight, { x: originalX, y: originalY })
            : null;
      const dirPrev = normalizeVec({ x: prevPt.x - originalX, y: prevPt.y - originalY });
      const dirAvg = nextPt
        ? normalizeVec({
            x: dirPrev.x + (nextPt.x - originalX) / Math.max(1, dist(nextPt, { x: originalX, y: originalY })),
            y: dirPrev.y + (nextPt.y - originalY) / Math.max(1, dist(nextPt, { x: originalX, y: originalY })),
          })
        : dirPrev;
      const sharpCandidates = part.corners;
      const bedMargin = 2;

      for (const flipX of flipOptions) {
        const candidateAngles = [...baseAngles];
        if (settings.rotationMode === 'free' && sharpCandidates.length > 0) {
          const flippedPart: PartContour = { ...part, transform: { ...part.transform, flipX } };
          for (const c of sharpCandidates.slice(0, 4)) {
            candidateAngles.push(rotationForCornerFacing(flippedPart, c.outwardNormal, dirPrev));
            if (Math.hypot(dirAvg.x, dirAvg.y) > 0.1) {
              candidateAngles.push(rotationForCornerFacing(flippedPart, c.outwardNormal, dirAvg));
            }
          }
          if (settings.balanceGravityRotation) {
            const zeroT: PartTransform = {
              x: 0,
              y: 0,
              rotationDeg: 0,
              flipX,
              flipY: part.transform.flipY,
            };
            const flippedCoG = getPartCenterOfGravity(part, zeroT);
            for (const c of sharpCandidates.slice(0, 6)) {
              const flippedCorner = transformPoint(part.localPoints[c.index], zeroT);
              const ux = flippedCorner.x - flippedCoG.x;
              const uy = flippedCorner.y - flippedCoG.y;
              if (Math.hypot(ux, uy) > 1) {
                candidateAngles.push(normalizeAngleDeg(90 - (Math.atan2(uy, ux) * 180) / Math.PI));
              }
            }
          }
        }

        // Deduplicate near-identical candidate angles within 2° for faster mobile sweeps
        const uniqueAngles: number[] = [];
        for (const rawAng of candidateAngles) {
          const a = normalizeAngleDeg(rawAng);
          if (!uniqueAngles.some((u) => Math.min(Math.abs(u - a), 360 - Math.abs(u - a)) < 2)) {
            uniqueAngles.push(a);
          }
        }

        for (const ang of uniqueAngles) {
          const normAng = normalizeAngleDeg(ang);
          let testT: PartTransform = {
            ...part.transform,
            x: originalX,
            y: originalY,
            rotationDeg: normAng,
            flipX,
          };
          let testPts = getWorldPoints(part, testT);
          let testBb = getBoundingBox(testPts);

          // If rotating near a bed edge clips outside bounds, nudge minimally inward
          let shiftX = 0;
          let shiftY = 0;
          if (testBb.minX < bedMargin) shiftX = bedMargin - testBb.minX;
          else if (testBb.maxX > settings.bedWidth - bedMargin) shiftX = settings.bedWidth - bedMargin - testBb.maxX;
          if (testBb.minY < bedMargin) shiftY = bedMargin - testBb.minY;
          else if (testBb.maxY > settings.bedHeight - bedMargin) shiftY = settings.bedHeight - bedMargin - testBb.maxY;

          if (shiftX !== 0 || shiftY !== 0) {
            testT = { ...testT, x: testT.x + shiftX, y: testT.y + shiftY };
            testPts = testPts.map((pt) => ({ x: pt.x + shiftX, y: pt.y + shiftY }));
            testBb = {
              minX: testBb.minX + shiftX,
              maxX: testBb.maxX + shiftX,
              minY: testBb.minY + shiftY,
              maxY: testBb.maxY + shiftY,
              width: testBb.width,
              height: testBb.height,
            };
          }

          if (!isPolygonInBed(testPts, settings.bedWidth, settings.bedHeight, bedMargin)) continue;
          let collides = false;
          for (const o of others) {
            if (!bboxesOverlap(testBb, o.bb, gap)) continue;
            if (polygonsOverlapOrTooClose(testPts, testBb, o.pts, o.bb, gap)) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

          part.transform.x = testT.x;
          part.transform.y = testT.y;
          part.transform.rotationDeg = normAng;
          part.transform.flipX = flipX;
          const cost = evalGlobalCost(working, false);
          if (cost + 0.25 < bestCost) {
            bestCost = cost;
            bestX = testT.x;
            bestY = testT.y;
            bestAngle = normAng;
            bestFlipX = flipX;
          }
        }
      }

      part.transform.x = bestX;
      part.transform.y = bestY;
      part.transform.rotationDeg = bestAngle;
      part.transform.flipX = bestFlipX;
      currentBestCost = bestCost;
    }
  }

  return working;
}
