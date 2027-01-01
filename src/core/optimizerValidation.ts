import type {
  BoundingBox,
  BridgeCrossingIssue,
  CutPathClearanceIssue,
  ComputedToolpath,
  MachineSettings,
  OverlapPairIssue,
  PartContour,
  Point2D,
  TopFinishViolation,
  ToolpathSegment,
  ValidationResult,
  UpperPartFirstViolation,
  VerticalSlitViolation,
  UncompletedPartWirePassViolation,
} from '../types/cad';
import {
  dist,
  getBoundingBoxFlat,
  getCachedOffsetClosedContour,
  getLocalPointsFlat,
  getWorldHoles,
  isPolygonInBedFlat,
  pointToSegmentDist,
  pointToSegmentDistSqCoords,
  polygonsOverlapOrTooCloseFlat,
  segmentCrossesPolygonInteriorFlat,
  segmentsIntersectCoords,
  transformPoint,
  transformPointsFlat,
} from './geometry';
import {
  MIN_CUT_PATH_CLEARANCE_MM,
  TOP_FINISH_TOLERANCE_MM,
  classifyFinishSegment,
} from './optimizerPath';
import { FlatBoxRTree } from './spatialIndex';

function cutPathEdgeDistanceCoords(
  aSx: number,
  aSy: number,
  aEx: number,
  aEy: number,
  bSx: number,
  bSy: number,
  bEx: number,
  bEy: number,
): number {
  if (segmentsIntersectCoords(aSx, aSy, aEx, aEy, bSx, bSy, bEx, bEy, false)) return 0;
  const dSq = Math.min(
    pointToSegmentDistSqCoords(aSx, aSy, bSx, bSy, bEx, bEy),
    pointToSegmentDistSqCoords(aEx, aEy, bSx, bSy, bEx, bEy),
    pointToSegmentDistSqCoords(bSx, bSy, aSx, aSy, aEx, aEy),
    pointToSegmentDistSqCoords(bEx, bEy, aSx, aSy, aEx, aEy),
  );
  return Math.sqrt(dSq);
}

function sharesEndpointCoords(
  aSx: number,
  aSy: number,
  aEx: number,
  aEy: number,
  bSx: number,
  bSy: number,
  bEx: number,
  bEy: number,
): boolean {
  const tolSq = 1e-6;
  const dx1 = aSx - bSx;
  const dy1 = aSy - bSy;
  if (dx1 * dx1 + dy1 * dy1 < tolSq) return true;
  const dx2 = aSx - bEx;
  const dy2 = aSy - bEy;
  if (dx2 * dx2 + dy2 * dy2 < tolSq) return true;
  const dx3 = aEx - bSx;
  const dy3 = aEy - bSy;
  if (dx3 * dx3 + dy3 * dy3 < tolSq) return true;
  const dx4 = aEx - bEx;
  const dy4 = aEy - bEy;
  return dx4 * dx4 + dy4 * dy4 < tolSq;
}

function overlapsBeyondEndpointCoords(
  aSx: number,
  aSy: number,
  aEx: number,
  aEy: number,
  bSx: number,
  bSy: number,
  bEx: number,
  bEy: number,
): boolean {
  const adx = aEx - aSx;
  const ady = aEy - aSy;
  const aLength = Math.hypot(adx, ady);
  const bdx = bEx - bSx;
  const bdy = bEy - bSy;
  const bLength = Math.hypot(bdx, bdy);
  if (aLength < 1e-6 || bLength < 1e-6) return false;

  const aDirX = adx / aLength;
  const aDirY = ady / aLength;
  const bDirX = bdx / bLength;
  const bDirY = bdy / bLength;
  if (Math.abs(aDirX * bDirY - aDirY * bDirX) > 1e-4) return false;

  const offX = bSx - aSx;
  const offY = bSy - aSy;
  if (Math.abs(offX * aDirY - offY * aDirX) > 1e-3) return false;

  const bStart = offX * aDirX + offY * aDirY;
  const bEnd = bStart + bdx * aDirX + bdy * aDirY;
  const overlap = Math.min(aLength, Math.max(bStart, bEnd)) - Math.max(0, Math.min(bStart, bEnd));
  return overlap > 1e-3;
}

function findCutPathClearanceIssues(toolpath: ComputedToolpath): CutPathClearanceIssue[] {
  const gridCellMm = 8;
  const sampleSpacingMm = 4;
  const maxIssues = 100;
  const clearanceLimit = MIN_CUT_PATH_CLEARANCE_MM - 1e-3;
  const clearanceBoxPad = MIN_CUT_PATH_CLEARANCE_MM;

  let totalEdgeCap = 0;
  for (let i = 0; i < toolpath.segments.length; i++) {
    const seg = toolpath.segments[i];
    if (seg.kind !== 'perimeter' && seg.kind !== 'slit' && seg.kind !== 'loop') continue;
    if (seg.points.length >= 2) totalEdgeCap += seg.points.length - 1;
  }
  if (totalEdgeCap === 0) return [];

  const eSegIdx = new Int32Array(totalEdgeCap);
  const eSx = new Float64Array(totalEdgeCap);
  const eSy = new Float64Array(totalEdgeCap);
  const eEx = new Float64Array(totalEdgeCap);
  const eEy = new Float64Array(totalEdgeCap);
  const eMinX = new Float64Array(totalEdgeCap);
  const eMinY = new Float64Array(totalEdgeCap);
  const eMaxX = new Float64Array(totalEdgeCap);
  const eMaxY = new Float64Array(totalEdgeCap);
  const eArcStart = new Float64Array(totalEdgeCap);
  const eArcEnd = new Float64Array(totalEdgeCap);
  const eSegRef = new Array<ToolpathSegment>(totalEdgeCap);
  const seenEdgeStamp = new Int32Array(totalEdgeCap);
  let stamp = 1;
  let edgeCount = 0;

  const edgeGrid = new Map<number, number[]>();
  const issues = new Map<string, CutPathClearanceIssue>();
  const slitJunctionsByPart = new Map<string, number[]>();
  for (const seg of toolpath.segments) {
    if (seg.kind !== 'slit' || !seg.partId || seg.points.length < 2) continue;
    let list = slitJunctionsByPart.get(seg.partId);
    if (!list) {
      list = [];
      slitJunctionsByPart.set(seg.partId, list);
    }
    const p0 = seg.points[0];
    const p1 = seg.points[seg.points.length - 1];
    list.push(p0.x, p0.y, p1.x, p1.y);
  }

  const nearSharedSlitJunction = (
    partId: string,
    aSx: number,
    aSy: number,
    aEx: number,
    aEy: number,
    bSx: number,
    bSy: number,
    bEx: number,
    bEy: number,
  ): boolean => {
    const junctions = slitJunctionsByPart.get(partId);
    if (!junctions || junctions.length === 0) return false;
    const rSq = 9.0; // 3.0^2
    for (let j = 0; j < junctions.length; j += 2) {
      const jx = junctions[j];
      const jy = junctions[j + 1];
      if (
        pointToSegmentDistSqCoords(jx, jy, aSx, aSy, aEx, aEy) <= rSq &&
        pointToSegmentDistSqCoords(jx, jy, bSx, bSy, bEx, bEy) <= rSq
      ) {
        return true;
      }
    }
    return false;
  };

  const cellKey = (cx: number, cy: number): number =>
    (cx + 1048576) * 2097152 + (cy + 1048576);

  const candidateIds: number[] = [];
  const occupiedCells: number[] = [];

  for (let segmentIndex = 0; segmentIndex < toolpath.segments.length; segmentIndex++) {
    const segment = toolpath.segments[segmentIndex];
    if (segment.kind !== 'perimeter' && segment.kind !== 'slit' && segment.kind !== 'loop') continue;

    let arcCursorMm = 0;
    const segClosedLoop =
      segment.kind === 'perimeter' &&
      segment.points.length >= 3 &&
      dist(segment.points[0], segment.points[segment.points.length - 1]) < 1e-2;
    const segPartId = segment.partId;
    const segKind = segment.kind;

    for (let pointIndex = 0; pointIndex + 1 < segment.points.length; pointIndex++) {
      if (issues.size >= maxIssues) break;
      const startPt = segment.points[pointIndex];
      const endPt = segment.points[pointIndex + 1];
      const sx = startPt.x;
      const sy = startPt.y;
      const ex = endPt.x;
      const ey = endPt.y;
      const dx = ex - sx;
      const dy = ey - sy;
      const edgeLen = Math.hypot(dx, dy);
      const arcStart = arcCursorMm;
      const arcEnd = arcCursorMm + edgeLen;
      arcCursorMm = arcEnd;

      const minX = sx < ex ? sx : ex;
      const maxX = sx > ex ? sx : ex;
      const minY = sy < ey ? sy : ey;
      const maxY = sy > ey ? sy : ey;
      const qMinX = minX - clearanceBoxPad;
      const qMaxX = maxX + clearanceBoxPad;
      const qMinY = minY - clearanceBoxPad;
      const qMaxY = maxY + clearanceBoxPad;

      const steps = Math.max(1, Math.ceil(edgeLen / sampleSpacingMm));
      candidateIds.length = 0;
      const curStamp = ++stamp;

      // Fast sample cell neighborhood lookup when short edge sits in <= 1 cell pair
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = sx + dx * t;
        const py = sy + dy * t;
        const cellX = Math.floor(px / gridCellMm);
        const cellY = Math.floor(py / gridCellMm);
        for (let ox = -1; ox <= 1; ox++) {
          for (let oy = -1; oy <= 1; oy++) {
            const bucket = edgeGrid.get(cellKey(cellX + ox, cellY + oy));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const cid = bucket[b];
              if (seenEdgeStamp[cid] !== curStamp) {
                seenEdgeStamp[cid] = curStamp;
                // AABB reject right at discovery avoids touching unrelated edges altogether
                if (
                  eMaxX[cid] >= qMinX &&
                  eMinX[cid] <= qMaxX &&
                  eMaxY[cid] >= qMinY &&
                  eMinY[cid] <= qMaxY
                ) {
                  candidateIds.push(cid);
                }
              }
            }
          }
        }
      }

      for (let c = 0; c < candidateIds.length; c++) {
        const cid = candidateIds[c];
        const prevSeg = eSegRef[cid];
        const prevSegIdx = eSegIdx[cid];
        const pSx = eSx[cid];
        const pSy = eSy[cid];
        const pEx = eEx[cid];
        const pEy = eEy[cid];

        if (
          segKind === 'slit' &&
          prevSeg.kind === 'slit' &&
          segPartId === prevSeg.partId
        ) {
          const adx1 = sx - pEx;
          const ady1 = sy - pEy;
          const adx2 = ex - pSx;
          const ady2 = ey - pSy;
          if (adx1 * adx1 + ady1 * ady1 < 1e-6 && adx2 * adx2 + ady2 * ady2 < 1e-6) {
            continue;
          }
        }

        const samePart = segPartId === prevSeg.partId && segPartId !== undefined;
        if (samePart && (segKind === 'loop' || prevSeg.kind === 'loop')) {
          continue;
        }

        const connectedAtSamePart =
          samePart && sharesEndpointCoords(sx, sy, ex, ey, pSx, pSy, pEx, pEy);
        const overlapsBeyond = overlapsBeyondEndpointCoords(sx, sy, ex, ey, pSx, pSy, pEx, pEy);
        if (connectedAtSamePart && !overlapsBeyond) continue;

        const intersectsProper = segmentsIntersectCoords(sx, sy, ex, ey, pSx, pSy, pEx, pEy, true);

        // Skip acute-corner / narrow V-tip pairs that sit locally within 25 mm along the same non-overlapping perimeter
        if (
          segKind === 'perimeter' &&
          segmentIndex === prevSegIdx &&
          !overlapsBeyond &&
          !intersectsProper
        ) {
          const directGap = Math.max(0, arcStart - eArcEnd[cid]);
          const wrapGap = segClosedLoop
            ? Math.max(0, eArcStart[cid] + (segment.lengthMm - arcEnd))
            : Infinity;
          if (Math.min(directGap, wrapGap) <= 25) continue;
        }

        // Skip non-crossing local tessellation edges right beside a hole slit junction on the same part
        if (
          samePart &&
          (segKind === 'perimeter' || prevSeg.kind === 'perimeter') &&
          !overlapsBeyond &&
          !intersectsProper &&
          nearSharedSlitJunction(segPartId!, sx, sy, ex, ey, pSx, pSy, pEx, pEy)
        ) {
          continue;
        }

        // Skip acute-corner / airfoil trailing-edge pairs split by a single same-part corner relief loop
        if (
          samePart &&
          segKind === 'perimeter' &&
          prevSeg.kind === 'perimeter' &&
          Math.abs(segmentIndex - prevSegIdx) === 2 &&
          !overlapsBeyond &&
          !intersectsProper
        ) {
          const midSeg = toolpath.segments[Math.min(segmentIndex, prevSegIdx) + 1];
          const firstSeg = prevSegIdx < segmentIndex ? prevSeg : segment;
          const secondSeg = prevSegIdx < segmentIndex ? segment : prevSeg;
          if (midSeg?.kind === 'loop' && midSeg.partId === segPartId && midSeg.points.length > 0) {
            const cornerPt = midSeg.points[0];
            const nearLoopCorner =
              pointToSegmentDistSqCoords(cornerPt.x, cornerPt.y, sx, sy, ex, ey) <= 625 &&
              pointToSegmentDistSqCoords(cornerPt.x, cornerPt.y, pSx, pSy, pEx, pEy) <= 625;
            const closurePt = firstSeg.points[0];
            const secondEnd = secondSeg.points[secondSeg.points.length - 1];
            const nearWrapClosure =
              closurePt !== undefined &&
              secondEnd !== undefined &&
              dist(closurePt, secondEnd) < 1e-2 &&
              pointToSegmentDistSqCoords(closurePt.x, closurePt.y, sx, sy, ex, ey) <= 625 &&
              pointToSegmentDistSqCoords(closurePt.x, closurePt.y, pSx, pSy, pEx, pEy) <= 625;
            if (nearLoopCorner || nearWrapClosure) {
              continue;
            }
          }
        }

        // Skip acute-corner / kerf-bevel edges meeting across the same part's closed entry/exit
        // junction when the outer loop was split by an inner hole detour or corner loop.
        if (
          samePart &&
          segKind === 'perimeter' &&
          prevSeg.kind === 'perimeter' &&
          segmentIndex !== prevSegIdx &&
          !overlapsBeyond &&
          !intersectsProper
        ) {
          const firstSeg = prevSegIdx < segmentIndex ? prevSeg : segment;
          const secondSeg = prevSegIdx < segmentIndex ? segment : prevSeg;
          const firstArcStart = prevSegIdx < segmentIndex ? eArcStart[cid] : arcStart;
          const secondArcEnd = prevSegIdx < segmentIndex ? arcEnd : eArcEnd[cid];
          const closureStart = firstSeg.points[0];
          const closureEnd = secondSeg.points[secondSeg.points.length - 1];
          let allSamePartBetween = true;
          const lo = Math.min(prevSegIdx, segmentIndex);
          const hi = Math.max(prevSegIdx, segmentIndex);
          for (let k = lo + 1; k < hi; k++) {
            if (toolpath.segments[k].partId !== segPartId) {
              allSamePartBetween = false;
              break;
            }
          }
          if (
            allSamePartBetween &&
            closureStart !== undefined &&
            closureEnd !== undefined &&
            dist(closureStart, closureEnd) < 1e-2 &&
            firstArcStart <= 25 &&
            secondSeg.lengthMm - secondArcEnd <= 25
          ) {
            continue;
          }
        }

        const clearanceMm = cutPathEdgeDistanceCoords(sx, sy, ex, ey, pSx, pSy, pEx, pEy);
        if (clearanceMm >= clearanceLimit) continue;

        const key = `${prevSegIdx}:${segmentIndex}`;
        const existingIssue = issues.get(key);
        if (!existingIssue) {
          issues.set(key, {
            previousSegmentIndex: prevSegIdx,
            segmentIndex,
            previousPartName: prevSeg.partName,
            partName: segment.partName,
            clearanceMm,
          });
          if (issues.size >= maxIssues) break;
        } else if (clearanceMm < existingIssue.clearanceMm) {
          issues.set(key, { ...existingIssue, clearanceMm });
        }
      }

      const edgeId = edgeCount++;
      eSegIdx[edgeId] = segmentIndex;
      eSx[edgeId] = sx;
      eSy[edgeId] = sy;
      eEx[edgeId] = ex;
      eEy[edgeId] = ey;
      eMinX[edgeId] = minX;
      eMinY[edgeId] = minY;
      eMaxX[edgeId] = maxX;
      eMaxY[edgeId] = maxY;
      eArcStart[edgeId] = arcStart;
      eArcEnd[edgeId] = arcEnd;
      eSegRef[edgeId] = segment;

      occupiedCells.length = 0;
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const k = cellKey(
          Math.floor((sx + dx * t) / gridCellMm),
          Math.floor((sy + dy * t) / gridCellMm),
        );
        if (occupiedCells.includes(k)) continue;
        occupiedCells.push(k);
        let cellEdges = edgeGrid.get(k);
        if (!cellEdges) {
          cellEdges = [edgeId];
          edgeGrid.set(k, cellEdges);
        } else {
          cellEdges.push(edgeId);
        }
      }
    }
    if (issues.size >= maxIssues) break;
  }

  return [...issues.values()];
}

interface ValidatedPolyEntry {
  part: PartContour;
  ptsFlat: Float64Array;
  rawPtsFlat: Float64Array;
  bb: BoundingBox;
  rawBb: BoundingBox;
  holes: Point2D[][] | null;
  idx: number;
}

/** Validate bed bounds, overlaps, bridge crossings, cut-path clearance, top-down order, top finish, vertical slits, and wire passes under unfinished parts */
export function validateLayoutAndToolpath(
  parts: PartContour[],
  toolpath: ComputedToolpath,
  settings: MachineSettings,
): ValidationResult {
  const orderedParts = [...parts].sort((a, b) => a.order - b.order);
  const kerfOffsetMm = Math.max(0, settings.kerfWidthMm || 0) * 0.5;
  const polys: ValidatedPolyEntry[] = orderedParts.map((p, idx) => {
    const rawPtsFlat = transformPointsFlat(getLocalPointsFlat(p.localPoints), p.transform);
    const rawBb = getBoundingBoxFlat(rawPtsFlat);
    let ptsFlat = rawPtsFlat;
    let bb = rawBb;
    if (kerfOffsetMm > 1e-4) {
      const offPts = getCachedOffsetClosedContour(p.localPoints, kerfOffsetMm).points;
      ptsFlat = transformPointsFlat(getLocalPointsFlat(offPts), p.transform);
      bb = getBoundingBoxFlat(ptsFlat);
    }
    return {
      part: p,
      ptsFlat,
      rawPtsFlat,
      bb,
      rawBb,
      holes: null,
      idx,
    };
  });
  const polyById = new Map(polys.map((item) => [item.part.id, item]));
  const getHolesForEntry = (item: ValidatedPolyEntry): Point2D[][] => {
    if (!item.holes) {
      item.holes =
        kerfOffsetMm > 1e-4
          ? (item.part.localHoles ?? []).map((lh) =>
              getCachedOffsetClosedContour(lh, -kerfOffsetMm).points.map((pt) =>
                transformPoint(pt, item.part.transform),
              ),
            )
          : getWorldHoles(item.part);
    }
    return item.holes;
  };

  const outOfBoundsPartIds: string[] = [];
  for (const item of polys) {
    if (!isPolygonInBedFlat(item.rawPtsFlat, item.rawPtsFlat.length, settings.bedWidth, settings.bedHeight, 0)) {
      outOfBoundsPartIds.push(item.part.id);
    }
  }

  const rawTree = FlatBoxRTree.fromItems(polys, (item) => item.rawBb);
  const cutTree = FlatBoxRTree.fromItems(polys, (item) => item.bb);

  const overlapMargin = Math.max(0, settings.clearanceMm * 0.25);
  const overlappingPairs: OverlapPairIssue[] = [];
  for (let i = 0; i < polys.length; i++) {
    const a = polys[i];
    const hitIndices: number[] = [];
    rawTree.forEachBoxHit(
      a.rawBb.minX - overlapMargin,
      a.rawBb.minY - overlapMargin,
      a.rawBb.maxX + overlapMargin,
      a.rawBb.maxY + overlapMargin,
      (b) => {
        if (b.idx <= i) return;
        if (
          polygonsOverlapOrTooCloseFlat(
            a.rawPtsFlat,
            a.rawPtsFlat.length,
            0,
            0,
            a.rawBb,
            b.rawPtsFlat,
            b.rawPtsFlat.length,
            0,
            0,
            b.rawBb,
            overlapMargin,
          )
        ) {
          hitIndices.push(b.idx);
        }
      },
    );
    if (hitIndices.length > 1) hitIndices.sort((x, y) => x - y);
    for (let k = 0; k < hitIndices.length; k++) {
      const b = polys[hitIndices[k]];
      overlappingPairs.push({
        partAId: a.part.id,
        partBId: b.part.id,
        partAName: a.part.name,
        partBName: b.part.name,
      });
    }
  }

  const bridgeCrossings: BridgeCrossingIssue[] = [];
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.kind !== 'bridge' && seg.kind !== 'lead_in' && seg.kind !== 'return') return;
    if (seg.points.length < 2) return;
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      cutTree.forEachSegmentHit(a.x, a.y, b.x, b.y, 0.02, (item) => {
        if (segmentCrossesPolygonInteriorFlat(a.x, a.y, b.x, b.y, item.ptsFlat, item.ptsFlat.length, item.bb)) {
          bridgeCrossings.push({
            segmentIndex: segIdx,
            crossedPartId: item.part.id,
            crossedPartName: item.part.name,
            from: a,
            to: b,
          });
        }
      });
    }
  });

  // 1. Upper-part-first precedence rule for stacked rows (same-row interlocked parts may sweep left-to-right)
  const upperPartFirstViolations: UpperPartFirstViolation[] = [];
  if (polys.length > 1) {
    const suffixMaxY = new Float64Array(polys.length);
    suffixMaxY[polys.length - 1] = polys[polys.length - 1].bb.maxY;
    for (let i = polys.length - 2; i >= 0; i--) {
      const prevMax = suffixMaxY[i + 1];
      const currMax = polys[i].bb.maxY;
      suffixMaxY[i] = currMax > prevMax ? currMax : prevMax;
    }
    for (let i = 0; i < polys.length - 1; i++) {
      const earlierBb = polys[i].bb;
      if (suffixMaxY[i + 1] <= earlierBb.maxY + TOP_FINISH_TOLERANCE_MM) continue;
      for (let j = i + 1; j < polys.length; j++) {
        const laterBb = polys[j].bb;
        if (laterBb.maxY <= earlierBb.maxY + TOP_FINISH_TOLERANCE_MM) continue;
        // Vertically overlapping parts belong to the same row (e.g., interlocked E/T/A letters)
        // and may be cut in a natural left-to-right sweep.
        const overlapY = Math.min(earlierBb.maxY, laterBb.maxY) - Math.max(earlierBb.minY, laterBb.minY);
        if (overlapY <= 5) {
          upperPartFirstViolations.push({
            partId: polys[j].part.id,
            partName: polys[j].part.name,
            earlierPartId: polys[i].part.id,
            earlierPartName: polys[i].part.name,
          });
        }
      }
    }
  }

  // 2. Closing point rule: bottom-horizontal or vertical closing segments are always valid;
  //    otherwise keep the finish in the upper half near the center of gravity.
  const lastPerimeterSegByPart = new Map<string, ToolpathSegment>();
  for (const seg of toolpath.segments) {
    if (seg.partId && seg.kind === 'perimeter' && seg.points.length >= 2) {
      lastPerimeterSegByPart.set(seg.partId, seg);
    }
  }
  const topFinishViolations: TopFinishViolation[] = [];
  for (const report of toolpath.partReports) {
    const item = polyById.get(report.partId);
    if (!item) continue;
    const midY = (item.bb.minY + item.bb.maxY) * 0.5;
    const dropMm = Math.max(0, item.bb.maxY - report.exitPoint.y);
    if (report.exitPoint.y < midY - 0.5) {
      const lastSeg = lastPerimeterSegByPart.get(report.partId);
      let isPreferredFinish = false;
      if (lastSeg && lastSeg.points.length >= 2) {
        const segPrev = lastSeg.points[lastSeg.points.length - 2];
        const segEnd = lastSeg.points[lastSeg.points.length - 1];
        if (dist(segEnd, report.exitPoint) <= 1.0) {
          isPreferredFinish =
            classifyFinishSegment(segPrev, segEnd, item.bb.minY, item.bb.height) !== 'none';
        }
      }
      if (!isPreferredFinish) {
        topFinishViolations.push({
          partId: report.partId,
          partName: report.partName,
          maxY: item.bb.maxY,
          finishY: report.exitPoint.y,
          dropMm,
        });
      }
    }
  }

  // 3. Vertical hole slits from above (deduplicated per paired entry/exit slit)
  const verticalSlitViolations: VerticalSlitViolation[] = [];
  const seenSlitKeys = new Set<string>();
  toolpath.segments.forEach((seg) => {
    if (seg.kind !== 'slit' || !seg.partId || seg.points.length < 2) return;
    const p0 = seg.points[0];
    const p1 = seg.points[seg.points.length - 1];
    const topPt = p0.y >= p1.y ? p0 : p1;
    const botPt = p0.y >= p1.y ? p1 : p0;
    const dy = topPt.y - botPt.y;
    const dx = Math.abs(topPt.x - botPt.x);
    const key = `${seg.partId}:${botPt.x.toFixed(1)},${botPt.y.toFixed(1)}:${topPt.x.toFixed(1)},${topPt.y.toFixed(1)}`;
    if (seenSlitKeys.has(key)) return;
    seenSlitKeys.add(key);

    if (dy <= 0.1 || dx > Math.max(1.5, dy * 0.15)) {
      const item = polyById.get(seg.partId);
      let holeIndex = 0;
      if (item) {
        let bestHoleDist = Infinity;
        getHolesForEntry(item).forEach((hole, hIdx) => {
          for (const hp of hole) {
            const d = dist(hp, botPt);
            if (d < bestHoleDist) {
              bestHoleDist = d;
              holeIndex = hIdx;
            }
          }
        });
      }
      verticalSlitViolations.push({
        partId: seg.partId,
        partName: seg.partName ?? seg.partId,
        holeIndex,
      });
    }
  });

  // 4. Never cut through the interior of a part that isn't finished yet.
  //    Passing underneath an uncut part's bounding box is allowed.
  const uncompletedPartWirePassViolations: UncompletedPartWirePassViolation[] = [];
  const lastSegIdxByPart = new Map<string, number>();
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.partId && (seg.kind === 'perimeter' || seg.kind === 'loop' || seg.kind === 'slit')) {
      lastSegIdxByPart.set(seg.partId, segIdx);
    }
  });
  const seenUnderKeys = new Set<string>();
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.points.length < 2 || seg.kind === 'remnant_cut') return;
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      const segMinX = Math.min(a.x, b.x);
      const segMaxX = Math.max(a.x, b.x);
      const segMinY = Math.min(a.y, b.y);
      const segMaxY = Math.max(a.y, b.y);
      cutTree.forEachBoxHit(
        segMinX - 0.01,
        segMinY - 0.01,
        segMaxX + 0.01,
        segMaxY + 0.01,
        (item) => {
          if (seg.partId === item.part.id) return;
          const finishIdx = lastSegIdxByPart.get(item.part.id) ?? -1;
          if (finishIdx >= 0 && segIdx >= finishIdx) return;
          const underKey = `${item.part.id}:${segIdx}`;
          if (seenUnderKeys.has(underKey)) return;

          const entersInterior = segmentCrossesPolygonInteriorFlat(
            a.x,
            a.y,
            b.x,
            b.y,
            item.ptsFlat,
            item.ptsFlat.length,
            item.bb,
          );
          if (entersInterior) {
            seenUnderKeys.add(underKey);
            uncompletedPartWirePassViolations.push({
              partId: item.part.id,
              partName: item.part.name,
              crossingSegmentIndex: segIdx,
            });
          }
        },
      );
    }
  });

  const cutPathClearanceIssues = findCutPathClearanceIssues(toolpath);
  const smoothFallbackPartIds = toolpath.partReports
    .filter((r) => r.entryStatus === 'fallback_smooth' || r.entryStatus === 'pinned_smooth')
    .map((r) => r.partId);

  return {
    outOfBoundsPartIds,
    overlappingPairs,
    bridgeCrossings,
    cutPathClearanceIssues,
    upperPartFirstViolations,
    topFinishViolations,
    verticalSlitViolations,
    uncompletedPartWirePassViolations,
    unroutedTravelCount: toolpath.unroutedTravelCount,
    smoothFallbackPartIds,
    avgMomentArmXMm: toolpath.avgMomentArmXMm,
    maxMomentArmXMm: toolpath.maxMomentArmXMm,
    isValid:
      outOfBoundsPartIds.length === 0 &&
      overlappingPairs.length === 0 &&
      bridgeCrossings.length === 0 &&
      cutPathClearanceIssues.length === 0 &&
      upperPartFirstViolations.length === 0 &&
      topFinishViolations.length === 0 &&
      verticalSlitViolations.length === 0 &&
      uncompletedPartWirePassViolations.length === 0 &&
      toolpath.unroutedTravelCount === 0,
  };
}
