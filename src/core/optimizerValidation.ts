import type {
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
  getBoundingBox,
  getCachedOffsetClosedContour,
  getWorldHoles,
  getWorldPoints,
  isPolygonInBed,
  pointToSegmentDist,
  polygonsOverlapOrTooClose,
  segmentCrossesPolygonInterior,
  segmentsIntersect,
  transformPoint,
} from './geometry';
import {
  MIN_CUT_PATH_CLEARANCE_MM,
  TOP_FINISH_TOLERANCE_MM,
} from './optimizerPath';
import { FlatBoxRTree } from './spatialIndex';

interface CutPathEdge {
  segmentIndex: number;
  segment: ToolpathSegment;
  start: Point2D;
  end: Point2D;
  arcStartMm: number;
  arcEndMm: number;
}

function cutPathEdgeDistance(a: CutPathEdge, b: CutPathEdge): number {
  if (segmentsIntersect(a.start, a.end, b.start, b.end)) return 0;
  return Math.min(
    pointToSegmentDist(a.start, b.start, b.end),
    pointToSegmentDist(a.end, b.start, b.end),
    pointToSegmentDist(b.start, a.start, a.end),
    pointToSegmentDist(b.end, a.start, a.end),
  );
}

function sharesEndpoint(a: CutPathEdge, b: CutPathEdge): boolean {
  const same = (p: Point2D, q: Point2D) => dist(p, q) < 1e-3;
  return (
    same(a.start, b.start) ||
    same(a.start, b.end) ||
    same(a.end, b.start) ||
    same(a.end, b.end)
  );
}

function overlapsBeyondEndpoint(a: CutPathEdge, b: CutPathEdge): boolean {
  const aLength = dist(a.start, a.end);
  const bLength = dist(b.start, b.end);
  if (aLength < 1e-6 || bLength < 1e-6) return false;

  const aDir = { x: (a.end.x - a.start.x) / aLength, y: (a.end.y - a.start.y) / aLength };
  const bDir = { x: (b.end.x - b.start.x) / bLength, y: (b.end.y - b.start.y) / bLength };
  if (Math.abs(aDir.x * bDir.y - aDir.y * bDir.x) > 1e-4) return false;

  const offset = { x: b.start.x - a.start.x, y: b.start.y - a.start.y };
  if (Math.abs(offset.x * aDir.y - offset.y * aDir.x) > 1e-3) return false;

  const bStart = offset.x * aDir.x + offset.y * aDir.y;
  const bEnd = bStart + (b.end.x - b.start.x) * aDir.x + (b.end.y - b.start.y) * aDir.y;
  const overlap = Math.min(aLength, Math.max(bStart, bEnd)) - Math.max(0, Math.min(bStart, bEnd));
  return overlap > 1e-3;
}

function arePairedHoleSlits(
  a: CutPathEdge,
  b: CutPathEdge,
  _segments: ToolpathSegment[],
): boolean {
  if (
    a.segment.kind !== 'slit' ||
    b.segment.kind !== 'slit' ||
    a.segment.partId !== b.segment.partId
  ) {
    return false;
  }
  return dist(a.start, b.end) < 1e-3 && dist(a.end, b.start) < 1e-3;
}

function findCutPathClearanceIssues(toolpath: ComputedToolpath): CutPathClearanceIssue[] {
  const gridCellMm = 8;
  const sampleSpacingMm = 4;
  const maxIssues = 100;
  const edges: CutPathEdge[] = [];
  const edgeGrid = new Map<string, number[]>();
  const issues = new Map<string, CutPathClearanceIssue>();
  const slitJunctionsByPart = new Map<string, Point2D[]>();
  for (const seg of toolpath.segments) {
    if (seg.kind !== 'slit' || !seg.partId || seg.points.length < 2) continue;
    const list = slitJunctionsByPart.get(seg.partId) ?? [];
    list.push(seg.points[0], seg.points[seg.points.length - 1]);
    slitJunctionsByPart.set(seg.partId, list);
  }
  const nearSharedSlitJunction = (a: CutPathEdge, b: CutPathEdge): boolean => {
    if (!a.segment.partId || a.segment.partId !== b.segment.partId) return false;
    const junctions = slitJunctionsByPart.get(a.segment.partId);
    if (!junctions || junctions.length === 0) return false;
    const isNear = (e: CutPathEdge, j: Point2D, r: number) =>
      pointToSegmentDist(j, e.start, e.end) <= r;
    const r = 3.0;
    for (const j of junctions) {
      if (isNear(a, j, r) && isNear(b, j, r)) return true;
    }
    return false;
  };

  const cellKey = (x: number, y: number) => `${x},${y}`;
  const visitSamples = (edge: CutPathEdge, visit: (point: Point2D) => void) => {
    const length = dist(edge.start, edge.end);
    const steps = Math.max(1, Math.ceil(length / sampleSpacingMm));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      visit({
        x: edge.start.x + (edge.end.x - edge.start.x) * t,
        y: edge.start.y + (edge.end.y - edge.start.y) * t,
      });
    }
  };

  for (let segmentIndex = 0; segmentIndex < toolpath.segments.length; segmentIndex++) {
    const segment = toolpath.segments[segmentIndex];
    if (segment.kind !== 'perimeter' && segment.kind !== 'slit' && segment.kind !== 'loop') continue;

    let arcCursorMm = 0;
    const segClosedLoop =
      segment.kind === 'perimeter' &&
      segment.points.length >= 3 &&
      dist(segment.points[0], segment.points[segment.points.length - 1]) < 1e-2;
    for (let pointIndex = 0; pointIndex + 1 < segment.points.length; pointIndex++) {
      if (issues.size >= maxIssues) break;
      const startPt = segment.points[pointIndex];
      const endPt = segment.points[pointIndex + 1];
      const edgeLen = dist(startPt, endPt);
      const edge: CutPathEdge = {
        segmentIndex,
        segment,
        start: startPt,
        end: endPt,
        arcStartMm: arcCursorMm,
        arcEndMm: arcCursorMm + edgeLen,
      };
      arcCursorMm += edgeLen;
      const candidateIds = new Set<number>();

      visitSamples(edge, (point) => {
        const cellX = Math.floor(point.x / gridCellMm);
        const cellY = Math.floor(point.y / gridCellMm);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (const candidateId of edgeGrid.get(cellKey(cellX + dx, cellY + dy)) ?? []) {
              candidateIds.add(candidateId);
            }
          }
        }
      });

      for (const candidateId of candidateIds) {
        const previous = edges[candidateId];
        if (arePairedHoleSlits(edge, previous, toolpath.segments)) continue;
        if (
          (edge.segment.kind === 'loop' || previous.segment.kind === 'loop') &&
          edge.segment.partId === previous.segment.partId &&
          edge.segment.partId !== undefined
        ) {
          continue;
        }

        const connectedAtSamePart =
          edge.segment.partId === previous.segment.partId &&
          edge.segment.partId !== undefined &&
          sharesEndpoint(edge, previous);
        if (connectedAtSamePart && !overlapsBeyondEndpoint(edge, previous)) continue;

        // Skip acute-corner / narrow V-tip pairs that sit locally within 25 mm along the same non-overlapping perimeter
        if (
          edge.segment.kind === 'perimeter' &&
          edge.segmentIndex === previous.segmentIndex &&
          !overlapsBeyondEndpoint(edge, previous) &&
          !segmentsIntersect(edge.start, edge.end, previous.start, previous.end, true)
        ) {
          const directGap = Math.max(0, edge.arcStartMm - previous.arcEndMm);
          const wrapGap = segClosedLoop
            ? Math.max(0, previous.arcStartMm + (segment.lengthMm - edge.arcEndMm))
            : Infinity;
          if (Math.min(directGap, wrapGap) <= 25) continue;
        }

        // Skip non-crossing local tessellation edges right beside a hole slit junction on the same part
        if (
          edge.segment.partId === previous.segment.partId &&
          edge.segment.partId !== undefined &&
          (edge.segment.kind === 'perimeter' || previous.segment.kind === 'perimeter') &&
          !overlapsBeyondEndpoint(edge, previous) &&
          !segmentsIntersect(edge.start, edge.end, previous.start, previous.end, true) &&
          nearSharedSlitJunction(edge, previous)
        ) {
          continue;
        }

        // Skip acute-corner / airfoil trailing-edge pairs split by a single same-part corner relief loop
        if (
          edge.segment.partId === previous.segment.partId &&
          edge.segment.partId !== undefined &&
          edge.segment.kind === 'perimeter' &&
          previous.segment.kind === 'perimeter' &&
          Math.abs(edge.segmentIndex - previous.segmentIndex) === 2 &&
          !overlapsBeyondEndpoint(edge, previous) &&
          !segmentsIntersect(edge.start, edge.end, previous.start, previous.end, true)
        ) {
          const midSeg = toolpath.segments[Math.min(edge.segmentIndex, previous.segmentIndex) + 1];
          const firstSeg = previous.segmentIndex < edge.segmentIndex ? previous.segment : edge.segment;
          const secondSeg = previous.segmentIndex < edge.segmentIndex ? edge.segment : previous.segment;
          if (midSeg?.kind === 'loop' && midSeg.partId === edge.segment.partId && midSeg.points.length > 0) {
            const cornerPt = midSeg.points[0];
            const nearLoopCorner =
              pointToSegmentDist(cornerPt, edge.start, edge.end) <= 25 &&
              pointToSegmentDist(cornerPt, previous.start, previous.end) <= 25;
            const closurePt = firstSeg.points[0];
            const secondEnd = secondSeg.points[secondSeg.points.length - 1];
            const nearWrapClosure =
              closurePt !== undefined &&
              secondEnd !== undefined &&
              dist(closurePt, secondEnd) < 1e-2 &&
              pointToSegmentDist(closurePt, edge.start, edge.end) <= 25 &&
              pointToSegmentDist(closurePt, previous.start, previous.end) <= 25;
            if (nearLoopCorner || nearWrapClosure) {
              continue;
            }
          }
        }

        // Skip acute-corner / kerf-bevel edges meeting across the same part's closed entry/exit
        // junction when the outer loop was split by an inner hole detour or corner loop.
        if (
          edge.segment.partId === previous.segment.partId &&
          edge.segment.partId !== undefined &&
          edge.segment.kind === 'perimeter' &&
          previous.segment.kind === 'perimeter' &&
          edge.segmentIndex !== previous.segmentIndex &&
          !overlapsBeyondEndpoint(edge, previous) &&
          !segmentsIntersect(edge.start, edge.end, previous.start, previous.end, true)
        ) {
          const firstSeg = previous.segmentIndex < edge.segmentIndex ? previous.segment : edge.segment;
          const secondSeg = previous.segmentIndex < edge.segmentIndex ? edge.segment : previous.segment;
          const firstEdge = previous.segmentIndex < edge.segmentIndex ? previous : edge;
          const secondEdge = previous.segmentIndex < edge.segmentIndex ? edge : previous;
          const closureStart = firstSeg.points[0];
          const closureEnd = secondSeg.points[secondSeg.points.length - 1];
          const allSamePartBetween = (() => {
            const lo = Math.min(previous.segmentIndex, edge.segmentIndex);
            const hi = Math.max(previous.segmentIndex, edge.segmentIndex);
            for (let k = lo + 1; k < hi; k++) {
              if (toolpath.segments[k].partId !== edge.segment.partId) return false;
            }
            return true;
          })();
          if (
            allSamePartBetween &&
            closureStart !== undefined &&
            closureEnd !== undefined &&
            dist(closureStart, closureEnd) < 1e-2 &&
            firstEdge.arcStartMm <= 25 &&
            secondSeg.lengthMm - secondEdge.arcEndMm <= 25
          ) {
            continue;
          }
        }

        const clearanceMm = cutPathEdgeDistance(edge, previous);
        if (clearanceMm >= MIN_CUT_PATH_CLEARANCE_MM - 1e-3) continue;

        const key = `${previous.segmentIndex}:${segmentIndex}`;
        const existingIssue = issues.get(key);
        if (!existingIssue) {
          issues.set(key, {
            previousSegmentIndex: previous.segmentIndex,
            segmentIndex,
            previousPartName: previous.segment.partName,
            partName: segment.partName,
            clearanceMm,
          });
          if (issues.size >= maxIssues) break;
        } else if (clearanceMm < existingIssue.clearanceMm) {
          issues.set(key, { ...existingIssue, clearanceMm });
        }
      }

      const edgeId = edges.push(edge) - 1;
      const occupiedCells = new Set<string>();
      visitSamples(edge, (point) => {
        const cellX = Math.floor(point.x / gridCellMm);
        const cellY = Math.floor(point.y / gridCellMm);
        const key = cellKey(cellX, cellY);
        if (occupiedCells.has(key)) return;
        occupiedCells.add(key);
        const cellEdges = edgeGrid.get(key) ?? [];
        cellEdges.push(edgeId);
        edgeGrid.set(key, cellEdges);
      });
    }
    if (issues.size >= maxIssues) break;
  }

  return [...issues.values()];
}

/** Validate bed bounds, overlaps, bridge crossings, cut-path clearance, top-down order, top finish, vertical slits, and wire passes under unfinished parts */
export function validateLayoutAndToolpath(
  parts: PartContour[],
  toolpath: ComputedToolpath,
  settings: MachineSettings,
): ValidationResult {
  const orderedParts = [...parts].sort((a, b) => a.order - b.order);
  const kerfOffsetMm = Math.max(0, settings.kerfWidthMm || 0) * 0.5;
  const polys = orderedParts.map((p) => {
    const rawPts = getWorldPoints(p);
    const pts = kerfOffsetMm > 1e-4
      ? getCachedOffsetClosedContour(p.localPoints, kerfOffsetMm).points.map((pt) =>
          transformPoint(pt, p.transform),
        )
      : rawPts;
    const holes = kerfOffsetMm > 1e-4
      ? (p.localHoles ?? []).map((lh) =>
          getCachedOffsetClosedContour(lh, -kerfOffsetMm).points.map((pt) =>
            transformPoint(pt, p.transform),
          ),
        )
      : getWorldHoles(p);
    return {
      part: p,
      pts,
      rawPts,
      holes,
      bb: getBoundingBox(pts),
      rawBb: getBoundingBox(rawPts),
    };
  });
  const polyById = new Map(polys.map((item) => [item.part.id, item]));

  const outOfBoundsPartIds: string[] = [];
  for (const item of polys) {
    if (!isPolygonInBed(item.rawPts, settings.bedWidth, settings.bedHeight, 0)) {
      outOfBoundsPartIds.push(item.part.id);
    }
  }

  const indexedPolys = polys.map((item, idx) => ({ ...item, idx }));
  const rawTree = FlatBoxRTree.fromItems(indexedPolys, (item) => item.rawBb);
  const cutTree = FlatBoxRTree.fromItems(polys, (item) => item.bb);

  const overlapMargin = Math.max(0, settings.clearanceMm * 0.25);
  const overlappingPairs: OverlapPairIssue[] = [];
  for (let i = 0; i < indexedPolys.length; i++) {
    const a = indexedPolys[i];
    const hitIndices: number[] = [];
    rawTree.forEachBoxHit(
      a.rawBb.minX - overlapMargin,
      a.rawBb.minY - overlapMargin,
      a.rawBb.maxX + overlapMargin,
      a.rawBb.maxY + overlapMargin,
      (b) => {
        if (b.idx <= i) return;
        if (polygonsOverlapOrTooClose(a.rawPts, a.rawBb, b.rawPts, b.rawBb, overlapMargin)) {
          hitIndices.push(b.idx);
        }
      },
    );
    if (hitIndices.length > 1) hitIndices.sort((x, y) => x - y);
    for (let k = 0; k < hitIndices.length; k++) {
      const b = indexedPolys[hitIndices[k]];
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
        if (segmentCrossesPolygonInterior(a, b, item.pts, item.bb)) {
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

  // 1. Hard upper-part-first precedence rule (O(N) suffixMaxY filter skips valid prefixes immediately)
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
      if (suffixMaxY[i + 1] <= polys[i].bb.maxY + TOP_FINISH_TOLERANCE_MM) continue;
      for (let j = i + 1; j < polys.length; j++) {
        if (polys[j].bb.maxY > polys[i].bb.maxY + TOP_FINISH_TOLERANCE_MM) {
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

  // 2. Finish at highest point rule (within 1.5 mm of part maxY)
  const topFinishViolations: TopFinishViolation[] = [];
  for (const report of toolpath.partReports) {
    const item = polyById.get(report.partId);
    if (!item) continue;
    const dropMm = item.bb.maxY - report.exitPoint.y;
    if (dropMm > TOP_FINISH_TOLERANCE_MM + 1e-3) {
      topFinishViolations.push({
        partId: report.partId,
        partName: report.partName,
        maxY: item.bb.maxY,
        finishY: report.exitPoint.y,
        dropMm,
      });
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
        item.holes.forEach((hole, hIdx) => {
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

  // 4. Never pass wire underneath a part that isn't finished yet (bounding-box check)
  const uncompletedPartWirePassViolations: UncompletedPartWirePassViolation[] = [];
  const lastSegIdxByPart = new Map<string, number>();
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.partId && (seg.kind === 'perimeter' || seg.kind === 'loop' || seg.kind === 'slit')) {
      lastSegIdxByPart.set(seg.partId, segIdx);
    }
  });
  const seenUnderKeys = new Set<string>();
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.points.length < 2) return;
    const isTravelOrSlit =
      seg.kind === 'lead_in' ||
      seg.kind === 'bridge' ||
      seg.kind === 'return' ||
      seg.kind === 'slit';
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
        isTravelOrSlit ? Infinity : segMaxY + 0.01,
        (item) => {
          if (seg.partId === item.part.id) return;
          const finishIdx = lastSegIdxByPart.get(item.part.id) ?? -1;
          if (finishIdx >= 0 && segIdx >= finishIdx) return;
          const underKey = `${item.part.id}:${segIdx}`;
          if (seenUnderKeys.has(underKey)) return;

          const overlapsX = segMaxX > item.bb.minX + 0.5 && segMinX < item.bb.maxX - 0.5;
          const passesUnder = isTravelOrSlit && overlapsX && segMinY < item.bb.minY - 0.5;
          const entersInterior = segmentCrossesPolygonInterior(a, b, item.pts, item.bb);
          if (passesUnder || entersInterior) {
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
