import type {
  BoundingBox,
  ComputedToolpath,
  MachineSettings,
  PartContour,
  PartTransform,
  Point2D,
} from '../types/cad';
import {
  DEG_TO_RAD,
  dist,
  getBoundingBox,
  getBoundingBoxFlat,
  getLocalPointsFlat,
  getPartCenterOfGravity,
  getSharpCornerTopAngles,
  getWorldHoles,
  getWorldPoints,
  hasTopSharpCornerAtAngle,
  isPolygonInBedFlat,
  normalizeAngleDeg,
  normalizeVec,
  polygonsOverlapOrTooCloseFlat,
  segmentCrossesPolygonInteriorFlat,
  simplifyFlatLoop,
  transformPoint,
  transformPointsFlat,
} from './geometry';
import {
  TOP_FINISH_TOLERANCE_MM,
  chooseBestHoleFirstEntry,
  chooseBestSingleCorner,
  computeToolpath,
  getStartAnchor,
} from './optimizerPath';
import { BoundingBoxSpatialIndex, FlatBoxRTree } from './spatialIndex';

/** Fast bridge-crossing count using R-tree segment queries */
function countBridgeCrossingsFast(
  parts: PartContour[],
  toolpath: ComputedToolpath,
): number {
  const polys = parts.map((p) => {
    const worldFlat = transformPointsFlat(getLocalPointsFlat(p.localPoints), p.transform);
    const { flat: pts } = simplifyFlatLoop(worldFlat, worldFlat.length, 20);
    return { pts, bb: getBoundingBoxFlat(pts) };
  });
  const polyTree = FlatBoxRTree.fromItems(polys, (item) => item.bb);
  let count = 0;
  for (const seg of toolpath.segments) {
    if (seg.kind !== 'bridge' && seg.kind !== 'lead_in' && seg.kind !== 'return') continue;
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      polyTree.forEachSegmentHit(a.x, a.y, b.x, b.y, 0.02, (item) => {
        if (segmentCrossesPolygonInteriorFlat(a.x, a.y, b.x, b.y, item.pts, item.pts.length, item.bb)) {
          count++;
        }
      });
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
export function optimizeSequenceOrderWithToolpath(
  parts: PartContour[],
  settings: MachineSettings,
  refineWithExact = true,
): { parts: PartContour[]; toolpath: ComputedToolpath | null } {
  if (parts.length <= 1) {
    return { parts: parts.map((p, i) => ({ ...p, order: i })), toolpath: null };
  }

  const maxYById = new Map<string, number>();
  const minXById = new Map<string, number>();
  const geometryById = new Map<string, { points: Point2D[]; holes: Point2D[][] }>();
  for (const p of parts) {
    const points = getWorldPoints(p);
    geometryById.set(p.id, { points, holes: getWorldHoles(p) });
    const bb = getBoundingBox(points);
    maxYById.set(p.id, bb.maxY);
    minXById.set(p.id, bb.minX);
  }

  const hasUpperPartViolation = (seq: PartContour[]) => {
    let minEarlierMaxY = Infinity;
    for (let i = 0; i < seq.length; i++) {
      const my = maxYById.get(seq[i].id) ?? -Infinity;
      if (my > minEarlierMaxY + TOP_FINISH_TOLERANCE_MM) return true;
      if (my < minEarlierMaxY) minEarlierMaxY = my;
    }
    return false;
  };

  // Pre-sort remaining descending by maxY so the hard top-down frontier is a short contiguous prefix
  const remaining = [...parts].sort(
    (a, b) => (maxYById.get(b.id) ?? 0) - (maxYById.get(a.id) ?? 0),
  );
  const anchor = getStartAnchor(settings.startEdge, settings.bedWidth, settings.bedHeight);
  const ordered: PartContour[] = [];
  const getEntryPoint = (part: PartContour, from: Point2D) => {
    const { points: worldPoints, holes } = geometryById.get(part.id)!;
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

  let currentPt = anchor;
  while (remaining.length > 0) {
    const maxRemY = maxYById.get(remaining[0].id) ?? -Infinity;
    const minFrontierY = maxRemY - TOP_FINISH_TOLERANCE_MM;
    let bestIdx = 0;
    let bestScore = Infinity;
    let bestEntry: Point2D | undefined;
    for (let i = 0; i < remaining.length; i++) {
      const my = maxYById.get(remaining[i].id) ?? -Infinity;
      if (my < minFrontierY) break;
      const entryPt = getEntryPoint(remaining[i], currentPt);
      const d = dist(currentPt, entryPt);
      if (d < bestScore) {
        bestScore = d;
        bestIdx = i;
        bestEntry = entryPt;
      }
    }
    const next = remaining.splice(bestIdx, 1)[0];
    ordered.push(next);
    currentPt = bestEntry ?? getEntryPoint(next, currentPt);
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
      return (
        (maxYById.get(b.id) ?? 0) - (maxYById.get(a.id) ?? 0) ||
        (minXById.get(a.id) ?? 0) - (minXById.get(b.id) ?? 0)
      );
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
    return { parts: withOrder(bestSeq), toolpath: null };
  }

  const exactCache = new Map<string, { cost: number; tp: ComputedToolpath | null; seq: PartContour[] }>();
  const scoreOrderExact = (seq: PartContour[]) => {
    const orderedSeq = withOrder(seq);
    if (hasUpperPartViolation(seq)) return { cost: Infinity, tp: null as ComputedToolpath | null, seq: orderedSeq };
    const key = seq.map((part) => part.id).join('|');
    const cached = exactCache.get(key);
    if (cached !== undefined) return cached;
    const tp = computeToolpath(orderedSeq, settings, true);
    const entry = { cost: toolpathRoutingCost(tp, settings), tp, seq: orderedSeq };
    exactCache.set(key, entry);
    return entry;
  };

  const nnRes = scoreOrderExact(ordered);
  const optRes = scoreOrderExact(bestSeq);
  const chosen = optRes.cost < nnRes.cost ? optRes : nnRes;
  return { parts: chosen.seq, toolpath: chosen.tp };
}

/** Nearest-neighbor + 2-opt swap ordering across part sequence with hard upper-part-first precedence */
export function optimizeSequenceOrder(
  parts: PartContour[],
  settings: MachineSettings,
  refineWithExact = true,
): PartContour[] {
  return optimizeSequenceOrderWithToolpath(parts, settings, refineWithExact).parts;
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

  const partById = new Map(working.map((p) => [p.id, p]));
  const localHoleFlatById = new Map<string, Float64Array>();
  for (const p of working) {
    if (p.localHoles && p.localHoles.length === 1) {
      localHoleFlatById.set(p.id, getLocalPointsFlat(p.localHoles[0]));
    }
  }

  const evalGlobalCost = (list: PartContour[], useDetours: boolean) => {
    const tp = computeToolpath(list, settings, useDetours);
    const crossCount = useDetours ? 0 : countBridgeCrossingsFast(list, tp);
    // Avoiding burn marks on smooth curves always outweighs travel distance and gravity torque.
    const smoothPenalty = (list.length - tp.sharpEntryCount) * 30_000;
    // Account for single-hole slit cutting length (in + out) so asymmetric parts like Letter A
    // rotate their shorter-slit corner toward the incoming bridge instead of cutting long diagonal slits!
    let slitCost = 0;
    for (const report of tp.partReports) {
      const holeFlat = localHoleFlatById.get(report.partId);
      if (!holeFlat || holeFlat.length === 0) continue;
      const part = partById.get(report.partId)!;
      const t = part.transform;
      const rad = t.rotationDeg * DEG_TO_RAD;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const sx = t.flipX ? -1 : 1;
      const sy = t.flipY ? -1 : 1;
      const ex = report.entryPoint.x;
      const ey = report.entryPoint.y;
      let minDSq = Infinity;
      for (let i = 0; i < holeFlat.length; i += 2) {
        const hx = holeFlat[i] * sx;
        const hy = holeFlat[i + 1] * sy;
        const wx = t.x + hx * cos - hy * sin - ex;
        const wy = t.y + hx * sin + hy * cos - ey;
        const dSq = wx * wx + wy * wy;
        if (dSq < minDSq) minDSq = dSq;
      }
      slitCost += Math.sqrt(minDSq) * 2.0;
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

  let maxFlatLen = 0;
  const localFlatById = new Map<string, Float64Array>();
  const workingGeom = working.map((o) => {
    const lf = getLocalPointsFlat(o.localPoints);
    localFlatById.set(o.id, lf);
    if (lf.length > maxFlatLen) maxFlatLen = lf.length;
    const flatPts = transformPointsFlat(lf, o.transform);
    return { flatPts, bb: getBoundingBoxFlat(flatPts) };
  });
  const workTestFlat = new Float64Array(maxFlatLen);
  let dimSum = 0;
  for (const g of workingGeom) dimSum += Math.max(g.bb.width, g.bb.height);
  const geomCellSize = Math.max(32, Math.min(180, Math.round((dimSum / Math.max(1, workingGeom.length)) + gap)));
  const geomIndex = new BoundingBoxSpatialIndex<number>(geomCellSize);
  const rebuildGeomIndex = () => {
    geomIndex.clear();
    for (let i = 0; i < workingGeom.length; i++) {
      geomIndex.insert(i, workingGeom[i].bb);
    }
  };
  rebuildGeomIndex();

  const passLimit = settings.allowMirroring || working.length > 5 ? 1 : 2;
  for (let pass = 0; pass < passLimit; pass++) {
    let passChanged = false;
    for (let idx = 0; idx < working.length; idx++) {
      const part = working[idx];
      if (part.locked) continue;

      const localFlat = localFlatById.get(part.id)!;
      const flatLen = localFlat.length;

      // Skip rotation sweep on nearly circular parts with zero sharp corners
      const lbb = getBoundingBoxFlat(localFlat, flatLen);
      if (part.corners.length === 0 && Math.abs(lbb.width - lbb.height) < Math.min(lbb.width, lbb.height) * 0.08) {
        continue;
      }

      const originalX = part.transform.x;
      const originalY = part.transform.y;
      const originalAngle = part.transform.rotationDeg;
      const originalFlipX = part.transform.flipX;
      const baseAngles = getCandidateAngles(settings, originalAngle);
      const flipOptions = settings.allowMirroring ? [false, true] : [originalFlipX];
      const hasAnySharpCorner = part.corners.some((c) => c.isSharp);

      let bestX = originalX;
      let bestY = originalY;
      let bestAngle = originalAngle;
      let bestFlipX = originalFlipX;
      let bestCost = currentBestCost;
      let bestFlatPts = workingGeom[idx].flatPts;
      let bestBb = workingGeom[idx].bb;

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
        if (settings.rotationMode !== 'locked' && sharpCandidates.length > 0) {
          const sharpTop = getSharpCornerTopAngles(part, flipX);
          for (const a of sharpTop.ortho) candidateAngles.push(a);
          if (settings.rotationMode === 'free') {
            for (const a of sharpTop.exact) candidateAngles.push(a);
          }
        }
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
        // Smooth-top angles incur a +30,000 burn-mark penalty, so skip them whenever sharp-top angles exist
        const sharpTopAngles = hasAnySharpCorner
          ? uniqueAngles.filter((a) => hasTopSharpCornerAtAngle(part, a, flipX))
          : [];
        const anglesToTest = sharpTopAngles.length > 0 ? sharpTopAngles : uniqueAngles;

        for (const ang of anglesToTest) {
          const normAng = normalizeAngleDeg(ang);
          const testT: PartTransform = {
            ...part.transform,
            x: originalX,
            y: originalY,
            rotationDeg: normAng,
            flipX,
          };
          transformPointsFlat(localFlat, testT, workTestFlat);
          let testBb = getBoundingBoxFlat(workTestFlat, flatLen);

          // If rotating near a bed edge clips outside bounds, nudge minimally inward
          let shiftX = 0;
          let shiftY = 0;
          if (testBb.minX < bedMargin) shiftX = bedMargin - testBb.minX;
          else if (testBb.maxX > settings.bedWidth - bedMargin) shiftX = settings.bedWidth - bedMargin - testBb.maxX;
          if (testBb.minY < bedMargin) shiftY = bedMargin - testBb.minY;
          else if (testBb.maxY > settings.bedHeight - bedMargin) shiftY = settings.bedHeight - bedMargin - testBb.maxY;

          if (shiftX !== 0 || shiftY !== 0) {
            testT.x += shiftX;
            testT.y += shiftY;
            testBb = {
              minX: testBb.minX + shiftX,
              maxX: testBb.maxX + shiftX,
              minY: testBb.minY + shiftY,
              maxY: testBb.maxY + shiftY,
              width: testBb.width,
              height: testBb.height,
            };
          }

          if (!isPolygonInBedFlat(workTestFlat, flatLen, settings.bedWidth, settings.bedHeight, bedMargin, shiftX, shiftY)) {
            continue;
          }
          const collides = geomIndex.some(
            testBb,
            gap,
            (otherIdx) =>
              otherIdx !== idx &&
              polygonsOverlapOrTooCloseFlat(
                workTestFlat,
                flatLen,
                shiftX,
                shiftY,
                testBb,
                workingGeom[otherIdx].flatPts,
                workingGeom[otherIdx].flatPts.length,
                0,
                0,
                workingGeom[otherIdx].bb,
                gap,
              ),
          );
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
            bestFlatPts = transformPointsFlat(localFlat, part.transform);
            bestBb = testBb;
          }
        }
      }

      const partChanged =
        Math.abs(bestAngle - originalAngle) > 0.5 ||
        bestFlipX !== originalFlipX ||
        Math.abs(bestX - originalX) > 0.5 ||
        Math.abs(bestY - originalY) > 0.5;
      if (partChanged) {
        passChanged = true;
      }
      part.transform.x = bestX;
      part.transform.y = bestY;
      part.transform.rotationDeg = bestAngle;
      part.transform.flipX = bestFlipX;
      if (partChanged) {
        workingGeom[idx] = { flatPts: bestFlatPts, bb: bestBb };
        rebuildGeomIndex();
      }
      currentBestCost = bestCost;
    }
    if (!passChanged) break;
  }

  return working;
}
