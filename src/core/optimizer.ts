import type {
  BoundingBox,
  BridgeCrossingIssue,
  CutPathClearanceIssue,
  ComputedToolpath,
  EntryCornerStatus,
  MachineSettings,
  OptimizationSummary,
  OverlapPairIssue,
  PartContour,
  PartPathReport,
  PartTransform,
  Point2D,
  StartEdge,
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
  getCandidateCorners,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  isPolygonInBed,
  normalizeAngleDeg,
  normalizeVec,
  offsetClosedContour,
  pointToSegmentDist,
  polygonsOverlapOrTooClose,
  polygonPerimeter,
  polylineLength,
  segmentCrossesPolygonInterior,
  segmentsIntersect,
  signedPolygonArea,
  transformDirection,
  transformPoint,
  bboxesOverlap,
} from './geometry';
import { routeSafeBridge, type ObstaclePoly } from './router';

const MIN_CUT_PATH_CLEARANCE_MM = 2;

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

export function getStartAnchor(
  edge: StartEdge,
  bedWidth: number,
  bedHeight: number,
  _target?: Point2D,
): Point2D {
  switch (edge) {
    case 'top-left':
    case 'top':
    case 'left':
      return { x: 0, y: bedHeight };
    case 'top-right':
      return { x: bedWidth, y: bedHeight };
    case 'bottom-right':
    case 'right':
      return { x: bedWidth, y: 0 };
    case 'bottom-left':
    case 'origin':
    case 'bottom':
    default:
      return { x: 0, y: 0 };
  }
}

interface CornerChoice {
  entryIdx: number;
  exitIdx: number;
  status: EntryCornerStatus;
  turnAngleDeg: number;
}

const TOP_FINISH_TOLERANCE_MM = 1.5;

/** Pick the best corner near the highest point (within 1.5 mm of maxY) for gravity-safe top-edge-last breakout */
function chooseBestSingleCorner(
  part: PartContour,
  worldPts: Point2D[],
  prevPt: Point2D,
  nextPt: Point2D | null,
  respectPinned: boolean,
): CornerChoice {
  const candidates = getCandidateCorners(part);

  if (respectPinned && part.pinnedEntryCornerIndex !== null && part.pinnedEntryCornerIndex < worldPts.length) {
    const pinnedMeta = part.corners.find((c) => c.index === part.pinnedEntryCornerIndex);
    return {
      entryIdx: part.pinnedEntryCornerIndex,
      exitIdx: part.pinnedEntryCornerIndex,
      status: pinnedMeta ? 'pinned_sharp' : 'pinned_smooth',
      turnAngleDeg: pinnedMeta?.turnAngleDeg ?? 0,
    };
  }

  // Hard rule: part must finish within 1.5 mm of its highest world vertex
  let worldMaxY = -Infinity;
  for (let i = 0; i < worldPts.length; i++) {
    if (worldPts[i].y > worldMaxY) worldMaxY = worldPts[i].y;
  }

  let topCandidates = candidates.filter(
    (c) => c.index < worldPts.length && worldPts[c.index].y >= worldMaxY - TOP_FINISH_TOLERANCE_MM,
  );

  // For curved/smooth parts with no detected corner near the top, synthesize top world vertex candidates
  if (topCandidates.length === 0) {
    const synth: typeof candidates = [];
    for (let i = 0; i < worldPts.length; i++) {
      if (worldPts[i].y >= worldMaxY - TOP_FINISH_TOLERANCE_MM) {
        const meta = part.corners.find((c) => c.index === i);
        synth.push(
          meta ?? {
            index: i,
            turnAngleDeg: 0,
            interiorAngleDeg: 180,
            isSharp: false,
            outwardNormal: { x: 0, y: 1 },
          },
        );
      }
    }
    if (synth.length > 0) {
      topCandidates = synth;
    } else {
      topCandidates = candidates;
    }
  }

  let bestIdx = topCandidates[0]?.index ?? 0;
  let bestTurn = topCandidates[0]?.turnAngleDeg ?? 0;
  let bestIsSharp = topCandidates[0]?.isSharp ?? false;
  let bestScore = Infinity;

  for (const c of topCandidates) {
    const pt = worldPts[c.index];
    const dPrev = dist(prevPt, pt);
    const dNext = nextPt ? dist(pt, nextPt) : 0;

    // Outward corner alignment bonus: incoming wire should approach from outside the corner apex
    const outDir = transformDirection(c.outwardNormal, part.transform);
    const toPrev = normalizeVec({ x: prevPt.x - pt.x, y: prevPt.y - pt.y });
    const alignPrev = toPrev.x * outDir.x + toPrev.y * outDir.y;

    let alignNext = 0;
    if (nextPt) {
      const toNext = normalizeVec({ x: nextPt.x - pt.x, y: nextPt.y - pt.y });
      alignNext = toNext.x * outDir.x + toNext.y * outDir.y;
    }

    // Strongly reward exposed convex sharp corners & outward alignment; penalize concave notches
    const n = worldPts.length;
    const prevV = worldPts[(c.index - 1 + n) % n];
    const nextV = worldPts[(c.index + 1) % n];
    const cross =
      (pt.x - prevV.x) * (nextV.y - pt.y) - (pt.y - prevV.y) * (nextV.x - pt.x);
    const windingSign = part.transform.flipX !== part.transform.flipY ? -1 : 1;
    const isConcave = cross * windingSign < -1e-2;
    const sharpBonus = c.isSharp ? -25 : 0;
    const concavePenalty = isConcave ? 15 : 0;
    const alignmentPenalty = (1 - alignPrev) * 2.0 + (nextPt ? (1 - alignNext) * 0.5 : 0);
    const heightTieBreak = (worldMaxY - pt.y) * 5.0;
    const score = dPrev + dNext * 0.15 + sharpBonus + concavePenalty + alignmentPenalty + heightTieBreak;

    if (score < bestScore) {
      bestScore = score;
      bestIdx = c.index;
      bestTurn = c.turnAngleDeg;
      bestIsSharp = c.isSharp;
    }
  }

  return {
    entryIdx: bestIdx,
    exitIdx: bestIdx,
    status: bestIsSharp ? 'sharp' : 'fallback_smooth',
    turnAngleDeg: bestTurn,
  };
}

function closestPointOnSegment(p: Point2D, a: Point2D, b: Point2D): { pt: Point2D; t: number; d: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return { pt: { x: a.x, y: a.y }, t: 0, d: dist(p, a) };
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const pt = { x: a.x + dx * t, y: a.y + dy * t };
  return { pt, t, d: dist(p, pt) };
}

interface HoleFirstEntryResult {
  choice: CornerChoice;
  holeVertexIdx: number;
  /** When entering perpendicular to a straight edge instead of a vertex */
  customOuterPt?: Point2D;
  /** Vertex index immediately before customOuterPt on the outer polygon */
  edgeStartIdx?: number;
}

/**
 * For single-hole parts (especially rounded rings, ovals, bezels, tri-cams, hex nuts,
 * and letters like A, O, R), pick the outer entry that makes the through-material slit
 * into the hole as short as possible, goes straight inside to cut the hole first,
 * returns along the exact same slit, and then cuts the outer contour.
 */
function chooseBestHoleFirstEntry(
  part: PartContour,
  worldPts: Point2D[],
  holes: Point2D[][],
  prevPt: Point2D,
  nextPt: Point2D | null,
  respectPinned: boolean,
): HoleFirstEntryResult {
  const hole = holes[0];
  const nOut = worldPts.length;
  const sharpMap = new Map(part.corners.map((c) => [c.index, c]));

  const findBestHoleVertForPoint = (oPt: Point2D) => {
    let minHv = 0;
    let minD = Infinity;
    for (let hv = 0; hv < hole.length; hv++) {
      const d = dist(oPt, hole[hv]);
      if (d < minD) {
        minD = d;
        minHv = hv;
      }
    }
    if (!slitPenalizesGeometry(oPt, hole[minHv], worldPts, holes, 0)) {
      return { hv: minHv, d: minD, blocked: false };
    }
    const ranked = hole
      .map((hPt, hv) => ({ hv, d: dist(oPt, hPt) }))
      .sort((a, b) => a.d - b.d);
    for (let r = 1; r < ranked.length; r++) {
      const cand = ranked[r];
      if (!slitPenalizesGeometry(oPt, hole[cand.hv], worldPts, holes, 0)) {
        return { hv: cand.hv, d: cand.d, blocked: false };
      }
    }
    return { hv: minHv, d: minD, blocked: true };
  };

  if (respectPinned && part.pinnedEntryCornerIndex !== null && part.pinnedEntryCornerIndex < nOut) {
    const entryIdx = part.pinnedEntryCornerIndex;
    const pinnedMeta = sharpMap.get(entryIdx);
    const { hv } = findBestHoleVertForPoint(worldPts[entryIdx]);
    return {
      choice: {
        entryIdx,
        exitIdx: entryIdx,
        status: pinnedMeta ? 'pinned_sharp' : 'pinned_smooth',
        turnAngleDeg: pinnedMeta?.turnAngleDeg ?? 0,
      },
      holeVertexIdx: hv,
    };
  }

  interface Candidate {
    entryIdx: number;
    pt: Point2D;
    hv: number;
    wallDist: number;
    blocked: boolean;
    isSharp: boolean;
    turnAngleDeg: number;
    outDir: Point2D;
    customOuterPt?: Point2D;
    edgeStartIdx?: number;
  }

  const candidates: Candidate[] = [];

  // 1. Evaluate all outer vertices (subsample only on very dense curves > 96 verts)
  const stride = nOut > 96 ? Math.max(1, Math.floor(nOut / 72)) : 1;
  const vertexIndices = new Set<number>();
  for (const c of part.corners) vertexIndices.add(c.index);
  for (let i = 0; i < nOut; i += stride) vertexIndices.add(i);

  for (const idx of vertexIndices) {
    const pt = worldPts[idx];
    const { hv, d: wallDist, blocked } = findBestHoleVertForPoint(pt);
    const sharpMeta = sharpMap.get(idx);
    const outDir = sharpMeta
      ? transformDirection(sharpMeta.outwardNormal, part.transform)
      : normalizeVec({ x: pt.x - part.transform.x, y: pt.y - part.transform.y });
    candidates.push({
      entryIdx: idx,
      pt,
      hv,
      wallDist,
      blocked,
      isSharp: Boolean(sharpMeta),
      turnAngleDeg: sharpMeta?.turnAngleDeg ?? 0,
      outDir,
    });
  }

  // 2. Evaluate perpendicular mid-edge projections onto straight outer edges so flat-sided
  //    parts (e.g. Hex Nut, Tri Cam, Rounded Bezel) can cut straight across the thinnest wall.
  let minVertSlit = Infinity;
  for (const c of candidates) {
    if (!c.blocked && c.wallDist < minVertSlit) minVertSlit = c.wallDist;
  }

  for (let i = 0; i < nOut; i++) {
    const a = worldPts[i];
    const b = worldPts[(i + 1) % nOut];
    const edgeLen = dist(a, b);
    if (edgeLen < 12) continue; // Tiny curve chord already well-represented by vertices
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    const halfEdge = edgeLen * 0.5;
    for (let hv = 0; hv < hole.length; hv++) {
      const hPt = hole[hv];
      if (Math.hypot(hPt.x - midX, hPt.y - midY) - halfEdge + 4.0 >= minVertSlit) continue;
      const proj = closestPointOnSegment(hPt, a, b);
      if (proj.t <= 0.06 || proj.t >= 0.94) continue;
      // Only add mid-edge entry if it beats the shortest vertex slit by a meaningful margin (> 4 mm)
      if (proj.d + 4.0 >= minVertSlit) continue;
      if (slitPenalizesGeometry(proj.pt, hPt, worldPts, holes, 0)) continue;
      const edgeDir = normalizeVec({ x: b.x - a.x, y: b.y - a.y });
      const rawOut = { x: edgeDir.y, y: -edgeDir.x };
      const toCenter = { x: proj.pt.x - hPt.x, y: proj.pt.y - hPt.y };
      const outDir = rawOut.x * toCenter.x + rawOut.y * toCenter.y >= 0 ? rawOut : { x: -rawOut.x, y: -rawOut.y };
      candidates.push({
        entryIdx: i,
        pt: proj.pt,
        hv,
        wallDist: proj.d,
        blocked: false,
        isSharp: false,
        turnAngleDeg: 0,
        outDir,
        customOuterPt: proj.pt,
        edgeStartIdx: i,
      });
    }
  }

  // Find highest vertex of the hole and max outer Y
  let highestHoleV = 0;
  let maxHoleY = -Infinity;
  for (let hv = 0; hv < hole.length; hv++) {
    if (hole[hv].y > maxHoleY) {
      maxHoleY = hole[hv].y;
      highestHoleV = hv;
    }
  }

  let maxY = -Infinity;
  for (let i = 0; i < nOut; i++) {
    if (worldPts[i].y > maxY) maxY = worldPts[i].y;
  }

  let best = candidates[0];
  let bestScore = Infinity;

  for (const c of candidates) {
    const dPrev = dist(prevPt, c.pt);
    const dNext = nextPt ? dist(c.pt, nextPt) : 0;

    // Count the complete in-and-out slit together with travel to and from this entry.
    const slitLength = c.wallDist * 2;
    const sharpTieBreak = part.corners.length > 0 && c.isSharp ? -0.25 : 0;

    // Gravity preference: reward entries at or above the hole (vertical slit from above) and highest part corner
    const verticalSlitBonus = c.pt.y >= hole[c.hv].y ? -2.0 : 2.0;
    const topHoleMatchBonus = c.hv === highestHoleV ? -1.5 : 0;
    const heightPenalty = (maxY - c.pt.y) * 0.35;

    const toPrev = normalizeVec({ x: prevPt.x - c.pt.x, y: prevPt.y - c.pt.y });
    const alignPrev = toPrev.x * c.outDir.x + toPrev.y * c.outDir.y;
    const alignPenalty = (1 - alignPrev) * 16;

    const score =
      slitLength +
      dPrev +
      dNext * 0.15 +
      sharpTieBreak +
      verticalSlitBonus +
      topHoleMatchBonus +
      heightPenalty +
      alignPenalty * 0.1 +
      (c.blocked ? 5000 : 0);

    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }

  return {
    choice: {
      entryIdx: best.entryIdx,
      exitIdx: best.entryIdx,
      status: best.customOuterPt ? 'fallback_smooth' : best.isSharp ? 'sharp' : 'fallback_smooth',
      turnAngleDeg: best.turnAngleDeg,
    },
    holeVertexIdx: best.hv,
    customOuterPt: best.customOuterPt,
    edgeStartIdx: best.edgeStartIdx,
  };
}

/** Pick an entry corner facing `prevPt` and a distinct exit corner facing `nextPt` for Split Pass mode */
function chooseSplitCorners(
  part: PartContour,
  worldPts: Point2D[],
  prevPt: Point2D,
  nextPt: Point2D,
  respectPinned: boolean,
): CornerChoice {
  const candidates = getCandidateCorners(part);
  let entryIdx = candidates[0]?.index ?? 0;
  let exitIdx = candidates[Math.min(1, candidates.length - 1)]?.index ?? 0;
  let entryTurn = 0;
  let entryIsSharp = false;
  let pinnedUsed = false;

  let maxY = -Infinity;
  for (const c of candidates) {
    if (worldPts[c.index].y > maxY) maxY = worldPts[c.index].y;
  }

  if (respectPinned && part.pinnedEntryCornerIndex !== null && part.pinnedEntryCornerIndex < worldPts.length) {
    entryIdx = part.pinnedEntryCornerIndex;
    const meta = part.corners.find((c) => c.index === entryIdx);
    entryTurn = meta?.turnAngleDeg ?? 0;
    entryIsSharp = Boolean(meta);
    pinnedUsed = true;
  } else {
    let bestIn = Infinity;
    for (const c of candidates) {
      const pt = worldPts[c.index];
      const outDir = transformDirection(c.outwardNormal, part.transform);
      const toPrev = normalizeVec({ x: prevPt.x - pt.x, y: prevPt.y - pt.y });
      const align = toPrev.x * outDir.x + toPrev.y * outDir.y;
      const heightPenalty = (maxY - pt.y) * 2.5;
      const score = dist(prevPt, pt) + (1 - align) * 0.25 + (c.isSharp ? 0 : 0.5) + heightPenalty;
      if (score < bestIn) {
        bestIn = score;
        entryIdx = c.index;
        entryTurn = c.turnAngleDeg;
        entryIsSharp = c.isSharp;
      }
    }
  }

  if (respectPinned && part.pinnedExitCornerIndex !== null && part.pinnedExitCornerIndex < worldPts.length) {
    exitIdx = part.pinnedExitCornerIndex;
  } else {
    let bestOut = Infinity;
    for (const c of candidates) {
      if (c.index === entryIdx && candidates.length > 1) continue;
      const pt = worldPts[c.index];
      const outDir = transformDirection(c.outwardNormal, part.transform);
      const toNext = normalizeVec({ x: nextPt.x - pt.x, y: nextPt.y - pt.y });
      const align = toNext.x * outDir.x + toNext.y * outDir.y;
      const heightPenalty = (maxY - pt.y) * 2.5;
      const score = dist(pt, nextPt) + (1 - align) * 0.25 + (c.isSharp ? 0 : 0.5) + heightPenalty;
      if (score < bestOut) {
        bestOut = score;
        exitIdx = c.index;
      }
    }
  }

  return {
    entryIdx,
    exitIdx,
    status: pinnedUsed
      ? entryIsSharp
        ? 'pinned_sharp'
        : 'pinned_smooth'
      : entryIsSharp
        ? 'sharp'
        : 'fallback_smooth',
    turnAngleDeg: entryTurn,
  };
}

interface HoleAttachment {
  holeIndex: number;
  holePts: Point2D[];
  holeVertexIdx: number;
  arcPos: number;
  distMm: number;
  /** Optional perpendicular mid-edge point along segment arcPts[arcPos] -> arcPts[arcPos + 1] */
  customOuterPt?: Point2D;
  /** Nested lower holes chained vertically upward into this hole */
  children?: HoleAttachment[];
}

/**
 * Checks whether a candidate slit segment from outer rim -> hole rim travels purely
 * through solid foam without crossing another outer edge or another hole.
 */
function slitPenalizesGeometry(
  outerPt: Point2D,
  holePt: Point2D,
  outerPoly: Point2D[],
  holes: Point2D[][],
  currentHoleIndex: number,
): boolean {
  const nOut = outerPoly.length;
  for (let i = 0; i < nOut; i++) {
    if (segmentsIntersect(outerPt, holePt, outerPoly[i], outerPoly[(i + 1) % nOut], true)) {
      return true;
    }
  }
  for (let h = 0; h < holes.length; h++) {
    if (h === currentHoleIndex) continue;
    const otherHole = holes[h];
    if (segmentCrossesPolygonInterior(outerPt, holePt, otherHole)) {
      return true;
    }
  }
  // Also reject slits that cut across the interior of the target hole itself
  const nHole = holes[currentHoleIndex].length;
  for (let i = 0; i < nHole; i++) {
    if (
      segmentsIntersect(
        outerPt,
        holePt,
        holes[currentHoleIndex][i],
        holes[currentHoleIndex][(i + 1) % nHole],
        true,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Compute strictly vertical-from-above slits connecting each hole's highest vertex
 * straight up to the outer contour arc. If straight-up from a hole's top vertex is
 * blocked by another hole (e.g. concentric bore under a bolt hole), searches nearby
 * upper vertices and minimal-tilt upward rays so every slit enters from above.
 */
function computeVerticalHoleAttachments(
  outerPoly: Point2D[],
  holes: Point2D[][],
  holeIndices: number[],
  arcPts: Point2D[],
): HoleAttachment[] {
  if (holeIndices.length === 0 || arcPts.length < 2) return [];

  const slitClearance = (a: Point2D, b: Point2D, c: Point2D, d: Point2D): number => {
    if (segmentsIntersect(a, b, c, d, true)) return 0;
    return Math.min(
      pointToSegmentDist(a, c, d),
      pointToSegmentDist(b, c, d),
      pointToSegmentDist(c, a, b),
      pointToSegmentDist(d, a, b),
    );
  };

  const hasClearanceFromOthersAndSlits = (
    topPt: Point2D,
    botPt: Point2D,
    hIdx: number,
    parentHoleIdx: number | null,
    existingSlits: Array<{ a: Point2D; b: Point2D }>,
    minGap: number,
  ): boolean => {
    for (let h = 0; h < holes.length; h++) {
      if (h === hIdx || h === parentHoleIdx) continue;
      const other = holes[h];
      for (let i = 0; i < other.length; i++) {
        if (slitClearance(topPt, botPt, other[i], other[(i + 1) % other.length]) < minGap) {
          return false;
        }
      }
    }
    for (const s of existingSlits) {
      if (slitClearance(topPt, botPt, s.a, s.b) < minGap) {
        return false;
      }
    }
    return true;
  };

  const findClosestUpwardHitOnPolyline = (
    holePt: Point2D,
    hIdx: number,
    targetPts: Point2D[],
    targetIsHole: number | null,
    slopeX: number,
    existingSlits: Array<{ a: Point2D; b: Point2D }>,
    minGap: number,
  ): { arcPos: number; outerPt: Point2D; len: number; isVertex: boolean } | null => {
    let best: { arcPos: number; outerPt: Point2D; len: number; isVertex: boolean } | null = null;
    for (let p = 0; p < targetPts.length - 1; p++) {
      const a = targetPts[p];
      const b = targetPts[p + 1];
      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const denom = slopeX * ey - ex;
      if (Math.abs(denom) < 1e-9) {
        if (Math.abs(slopeX) < 1e-9 && Math.abs(a.x - holePt.x) < 1e-3 && a.y > holePt.y + 1e-3) {
          const len = a.y - holePt.y;
          if (
            (!best || len < best.len) &&
            !slitPenalizesGeometry(a, holePt, outerPoly, holes, hIdx) &&
            hasClearanceFromOthersAndSlits(a, holePt, hIdx, targetIsHole, existingSlits, minGap)
          ) {
            best = { arcPos: p, outerPt: { x: a.x, y: a.y }, len, isVertex: true };
          }
        }
        continue;
      }
      const dx = a.x - holePt.x;
      const dy = a.y - holePt.y;
      const s = (dx * ey - dy * ex) / denom;
      const t = (dx - slopeX * dy) / denom;
      if (s <= 1e-3 || t < -1e-6 || t > 1 + 1e-6) continue;
      const clampedT = Math.max(0, Math.min(1, t));
      const hitPt: Point2D = { x: a.x + ex * clampedT, y: a.y + ey * clampedT };
      const len = dist(hitPt, holePt);
      if (best && len >= best.len) continue;
      if (slitPenalizesGeometry(hitPt, holePt, outerPoly, holes, hIdx)) continue;
      if (!hasClearanceFromOthersAndSlits(hitPt, holePt, hIdx, targetIsHole, existingSlits, minGap)) {
        continue;
      }
      const snapTol = Math.min(1.2, Math.max(0.08, (hitPt.y - holePt.y) * 0.1));
      if (
        (clampedT <= 1e-3 || dist(hitPt, a) < snapTol) &&
        !slitPenalizesGeometry(a, holePt, outerPoly, holes, hIdx) &&
        hasClearanceFromOthersAndSlits(a, holePt, hIdx, targetIsHole, existingSlits, minGap) &&
        Math.abs(a.x - holePt.x) <= Math.max(1.2, Math.max(0, a.y - holePt.y) * 0.12)
      ) {
        best = { arcPos: p, outerPt: { x: a.x, y: a.y }, len: dist(a, holePt), isVertex: true };
      } else if (
        (clampedT >= 1 - 1e-3 || dist(hitPt, b) < snapTol) &&
        !slitPenalizesGeometry(b, holePt, outerPoly, holes, hIdx) &&
        hasClearanceFromOthersAndSlits(b, holePt, hIdx, targetIsHole, existingSlits, minGap) &&
        Math.abs(b.x - holePt.x) <= Math.max(1.2, Math.max(0, b.y - holePt.y) * 0.12)
      ) {
        best = { arcPos: p + 1, outerPt: { x: b.x, y: b.y }, len: dist(b, holePt), isVertex: true };
      } else {
        best = { arcPos: p, outerPt: hitPt, len, isVertex: false };
      }
    }
    return best;
  };

  // Process holes top-to-bottom so upper holes attach to the outer rim first,
  // enabling stacked lower holes (e.g. concentric flange bores) to chain vertically upward.
  const orderedHoleIndices = [...holeIndices].sort((a, b) => {
    const maxYa = Math.max(...holes[a].map((p) => p.y));
    const maxYb = Math.max(...holes[b].map((p) => p.y));
    return maxYb - maxYa;
  });

  const rootAttachments: HoleAttachment[] = [];
  const placedAttachments: HoleAttachment[] = [];
  const existingSlits: Array<{ a: Point2D; b: Point2D }> = [];

  for (const hIdx of orderedHoleIndices) {
    const hole = holes[hIdx];
    if (!hole || hole.length === 0) continue;

    const rankedHv = hole
      .map((pt, hv) => ({ hv, y: pt.y }))
      .sort((a, b) => b.y - a.y);

    let chosen: {
      hv: number;
      arcPos: number;
      outerPt: Point2D;
      len: number;
      isVertex: boolean;
      parent?: HoleAttachment;
    } | null = null;

    // 1. Try strictly vertical upward ray (slopeX = 0) to the outer contour with full clearance
    for (const minGap of [MIN_CUT_PATH_CLEARANCE_MM, 0.5]) {
      for (const { hv } of rankedHv) {
        const hit = findClosestUpwardHitOnPolyline(hole[hv], hIdx, arcPts, null, 0, existingSlits, minGap);
        if (hit) {
          chosen = { hv, ...hit };
          break;
        }
      }
      if (chosen) break;
    }

    // 2. If another hole sits directly above (e.g. Pipe Flange center bore / Letter B lower bowl),
    // try chaining vertically straight up into an already-attached upper hole.
    if (!chosen && placedAttachments.length > 0) {
      for (const minGap of [MIN_CUT_PATH_CLEARANCE_MM, 0.5]) {
        for (const parent of placedAttachments) {
          const pLen = parent.holePts.length;
          const parentLoop: Point2D[] = [];
          for (let m = 0; m <= pLen; m++) {
            parentLoop.push(parent.holePts[(parent.holeVertexIdx + m) % pLen]);
          }
          for (const { hv } of rankedHv) {
            const hit = findClosestUpwardHitOnPolyline(
              hole[hv],
              hIdx,
              parentLoop,
              parent.holeIndex,
              0,
              existingSlits,
              minGap,
            );
            if (hit && (!chosen || hit.len < chosen.len)) {
              chosen = { hv, ...hit, parent };
            }
          }
        }
        if (chosen) break;
      }
    }

    // 3. Minimal upward tilt (still within validator's dx <= max(1.5, dy * 0.15) rule)
    if (!chosen) {
      const slopes = [0.04, -0.04, 0.08, -0.08, 0.12, -0.12, 0.14, -0.14];
      for (const slopeX of slopes) {
        for (const { hv } of rankedHv.slice(0, Math.min(6, rankedHv.length))) {
          const hit = findClosestUpwardHitOnPolyline(
            hole[hv],
            hIdx,
            arcPts,
            null,
            slopeX,
            existingSlits,
            0.5,
          );
          if (hit) {
            chosen = { hv, ...hit };
            break;
          }
        }
        if (chosen) break;
      }
    }

    if (chosen) {
      const att: HoleAttachment = {
        holeIndex: hIdx,
        holePts: hole,
        holeVertexIdx: chosen.hv,
        arcPos: chosen.arcPos,
        distMm: chosen.len,
        customOuterPt: chosen.isVertex ? undefined : chosen.outerPt,
      };
      existingSlits.push({ a: chosen.outerPt, b: hole[chosen.hv] });
      placedAttachments.push(att);
      if (chosen.parent) {
        chosen.parent.children = chosen.parent.children ?? [];
        chosen.parent.children.push(att);
      } else {
        rootAttachments.push(att);
      }
    } else {
      // Last-resort fallback
      const fallback = computeHoleAttachmentsForArc(
        { id: '', name: '', source: 'Sample', localPoints: [], originalTransform: { x: 0, y: 0, rotationDeg: 0, flipX: false, flipY: false }, transform: { x: 0, y: 0, rotationDeg: 0, flipX: false, flipY: false }, order: 0, locked: false, pinnedEntryCornerIndex: null, pinnedExitCornerIndex: null, corners: [] },
        outerPoly,
        holes,
        [hIdx],
        arcPts,
        arcPts.map((_, i) => i),
        false,
      );
      rootAttachments.push(...fallback);
    }
  }

  return rootAttachments;
}

/**
 * For each requested hole, pick the shortest valid zero-width slit connecting it
 * to a vertex (or perpendicular mid-edge point if > 4 mm shorter) along `arcPts`.
 */
function computeHoleAttachmentsForArc(
  part: PartContour,
  outerPoly: Point2D[],
  holes: Point2D[][],
  holeIndices: number[],
  arcPts: Point2D[],
  arcOriginalIndices: number[],
  allowEndVertex: boolean,
): HoleAttachment[] {
  if (holeIndices.length === 0 || arcPts.length === 0) return [];
  const sharpSet = new Set(part.corners.map((c) => c.index));
  const maxPos = allowEndVertex ? arcPts.length - 1 : Math.max(0, arcPts.length - 2);
  const attachments: HoleAttachment[] = [];

  for (const hIdx of holeIndices) {
    const hole = holes[hIdx];
    let bestScore = Infinity;
    let bestPos = 0;
    let bestHoleV = 0;
    let bestDist = Infinity;
    let bestCustomPt: Point2D | undefined;

    for (let p = 0; p <= maxPos; p++) {
      const oPt = arcPts[p];
      const sharpBonus = sharpSet.has(arcOriginalIndices[p]) ? -3.5 : 0;
      let minHv = 0;
      let minD = Infinity;
      for (let hv = 0; hv < hole.length; hv++) {
        const d = dist(oPt, hole[hv]);
        if (d < minD) {
          minD = d;
          minHv = hv;
        }
      }
      if (minD + sharpBonus >= bestScore) continue;
      if (!slitPenalizesGeometry(oPt, hole[minHv], outerPoly, holes, hIdx)) {
        const score = minD + sharpBonus;
        if (score < bestScore) {
          bestScore = score;
          bestPos = p;
          bestHoleV = minHv;
          bestDist = minD;
          bestCustomPt = undefined;
        }
        continue;
      }
      const ranked = hole
        .map((hPt, hv) => ({ hv, d: dist(oPt, hPt) }))
        .sort((a, b) => a.d - b.d);
      for (let r = 1; r < ranked.length; r++) {
        const cand = ranked[r];
        if (cand.d + sharpBonus >= bestScore) break;
        const collides = slitPenalizesGeometry(oPt, hole[cand.hv], outerPoly, holes, hIdx);
        const score = cand.d + sharpBonus + (collides ? 5000 : 0);
        if (score < bestScore) {
          bestScore = score;
          bestPos = p;
          bestHoleV = cand.hv;
          bestDist = cand.d;
          bestCustomPt = undefined;
        }
        if (!collides) break;
      }
    }

    // Check perpendicular mid-edge attachments along straight edges when > 4 mm shorter
    const bestVertDist = bestDist;
    for (let p = 0; p < arcPts.length - 1; p++) {
      const a = arcPts[p];
      const b = arcPts[p + 1];
      if (dist(a, b) < 12) continue;
      for (let hv = 0; hv < hole.length; hv++) {
        const hPt = hole[hv];
        const proj = closestPointOnSegment(hPt, a, b);
        if (proj.t <= 0.06 || proj.t >= 0.94) continue;
        if (proj.d + 4.0 >= bestVertDist || proj.d >= bestDist) continue;
        if (slitPenalizesGeometry(proj.pt, hPt, outerPoly, holes, hIdx)) continue;
        bestScore = proj.d;
        bestPos = p;
        bestHoleV = hv;
        bestDist = proj.d;
        bestCustomPt = proj.pt;
      }
    }

    attachments.push({
      holeIndex: hIdx,
      holePts: hole,
      holeVertexIdx: bestHoleV,
      arcPos: bestPos,
      distMm: bestDist,
      customOuterPt: bestCustomPt,
    });
  }

  return attachments;
}

/**
 * Build a smooth circular relief loop in the waste outside a convex corner so the hot wire
 * catches up before changing direction. Returns null for concave corners, angles excluded
 * by `settings.cornerLoopMode`, or loops that would encroach on the bed edge or nearby parts.
 */
function buildCornerLoopPoints(
  prevPt: Point2D,
  cornerPt: Point2D,
  nextPt: Point2D,
  outerPoly: Point2D[],
  holes: Point2D[][],
  partId: string,
  obstacles: ObstaclePoly[],
  settings: MachineSettings,
  existingLoops: Array<{ partId: string; pts: Point2D[]; bb: BoundingBox }> = [],
): Point2D[] | null {
  if (settings.cornerLoopMode === 'none') return null;

  const lenIn = dist(prevPt, cornerPt);
  const lenOut = dist(cornerPt, nextPt);
  if (lenIn < 0.8 || lenOut < 0.8) return null;

  const uIn = normalizeVec({ x: cornerPt.x - prevPt.x, y: cornerPt.y - prevPt.y });
  const uOut = normalizeVec({ x: nextPt.x - cornerPt.x, y: nextPt.y - cornerPt.y });
  const dot = Math.max(-1, Math.min(1, uIn.x * uOut.x + uIn.y * uOut.y));
  const alphaRad = Math.acos(dot);
  const turnDeg = (alphaRad * 180) / Math.PI;

  const minTurn = settings.minCornerAngleDeg;
  if (turnDeg < minTurn || turnDeg > 176) return null;

  const isSharpAngle = turnDeg >= 89.5; // interior <= 90.5 deg (acute and right corners)
  if (settings.cornerLoopMode === 'sharp' && !isSharpAngle) return null;
  if (settings.cornerLoopMode === 'flat' && isSharpAngle) return null;

  // Convex outer corner check: bisector pointing into waste must be outside outerPoly
  const bisectorOut = normalizeVec({ x: uIn.x - uOut.x, y: uIn.y - uOut.y });
  const probeDist = Math.min(0.25, lenIn * 0.25, lenOut * 0.25);
  const probePt = {
    x: cornerPt.x + bisectorOut.x * probeDist,
    y: cornerPt.y + bisectorOut.y * probeDist,
  };
  if (isPointInPolygon(probePt, outerPoly)) return null;

  const cross = uIn.x * uOut.y - uIn.y * uOut.x;
  const s = cross >= 0 ? 1 : -1;
  const nIn = { x: s * uIn.y, y: -s * uIn.x };
  const halfTan = Math.tan(alphaRad * 0.5);
  const baseSize = Math.max(0.5, Math.min(10, settings.cornerLoopSizeMm || 2.5));
  const minClear = Math.max(1.2, Math.min(2.0, settings.clearanceMm * 0.3));

  const trySize = (targetSize: number): Point2D[] | null => {
    const r = Math.min(targetSize * 0.65, targetSize / (1 + halfTan));
    const d = r * halfTan;
    if (r < 0.25 || d < 0.1) return null;

    const ptA = { x: cornerPt.x + uIn.x * d, y: cornerPt.y + uIn.y * d };
    const ptB = { x: cornerPt.x - uOut.x * d, y: cornerPt.y - uOut.y * d };
    const center = { x: ptA.x + nIn.x * r, y: ptA.y + nIn.y * r };
    const startAng = Math.atan2(ptA.y - center.y, ptA.x - center.x);
    const sweep = -s * (Math.PI * 2 - alphaRad);
    const steps = Math.max(8, Math.min(16, Math.ceil(((Math.abs(sweep) * 180) / Math.PI) / 24)));

    const pts: Point2D[] = [{ ...cornerPt }, ptA];
    for (let i = 1; i < steps; i++) {
      const ang = startAng + (sweep * i) / steps;
      pts.push({
        x: center.x + Math.cos(ang) * r,
        y: center.y + Math.sin(ang) * r,
      });
    }
    pts.push(ptB, { ...cornerPt });

    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i];
      if (p.x < 0.5 || p.y < 0.5 || p.x > settings.bedWidth - 0.5 || p.y > settings.bedHeight - 0.5) {
        return null;
      }
      if (isPointInPolygon(p, outerPoly)) return null;
      for (const h of holes) {
        if (isPointInPolygon(p, h)) return null;
      }
    }

    const loopBb = getBoundingBox(pts);
    for (let j = 0; j < pts.length - 1; j++) {
      const a = pts[j];
      const b = pts[j + 1];
      const isLeadEdge = j === 0 || j === pts.length - 2;
      for (let e = 0; e < outerPoly.length; e++) {
        const ea = outerPoly[e];
        const eb = outerPoly[(e + 1) % outerPoly.length];
        if (isLeadEdge && (dist(ea, cornerPt) < 1e-3 || dist(eb, cornerPt) < 1e-3)) {
          continue;
        }
        if (segmentsIntersect(a, b, ea, eb, true)) return null;
      }
      for (const h of holes) {
        for (let e = 0; e < h.length; e++) {
          if (segmentsIntersect(a, b, h[e], h[(e + 1) % h.length], true)) return null;
        }
      }
    }

    for (const obs of obstacles) {
      if (obs.id === partId) continue;
      if (!bboxesOverlap(loopBb, obs.bb, minClear)) continue;
      for (let i = 1; i < pts.length - 1; i++) {
        const p = pts[i];
        if (isPointInPolygon(p, obs.pts)) return null;
        for (let e = 0; e < obs.pts.length; e++) {
          if (pointToSegmentDist(p, obs.pts[e], obs.pts[(e + 1) % obs.pts.length]) < minClear) {
            return null;
          }
        }
      }
      for (let j = 0; j < pts.length - 1; j++) {
        if (segmentCrossesPolygonInterior(pts[j], pts[j + 1], obs.pts, obs.bb)) {
          return null;
        }
      }
    }

    // Keep relief loops clear of already-emitted loops on neighboring parts
    for (const other of existingLoops) {
      if (other.partId === partId) continue;
      if (!bboxesOverlap(loopBb, other.bb, MIN_CUT_PATH_CLEARANCE_MM)) continue;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        for (let j = 0; j < other.pts.length - 1; j++) {
          const c = other.pts[j];
          const d = other.pts[j + 1];
          if (segmentsIntersect(a, b, c, d, true)) return null;
          const dMin = Math.min(
            pointToSegmentDist(a, c, d),
            pointToSegmentDist(b, c, d),
            pointToSegmentDist(c, a, b),
            pointToSegmentDist(d, a, b),
          );
          if (dMin < MIN_CUT_PATH_CLEARANCE_MM) return null;
        }
      }
    }

    return pts;
  };

  return (
    trySize(baseSize) ??
    trySize(baseSize * 0.75) ??
    trySize(baseSize * 0.5) ??
    trySize(baseSize * 0.3) ??
    trySize(0.35) ??
    null
  );
}

/**
 * Emit an arc of the outer contour while branching into attached inner holes via
 * zero-width hot-wire slits (outerPt -> holePt -> full 360° hole -> outerPt).
 */
function emitArcWithHoleSlits(
  arcPts: Point2D[],
  attachments: HoleAttachment[],
  part: PartContour,
  pushSegment: (
    kind: ToolpathSegment['kind'],
    pts: Point2D[],
    part?: PartContour,
    detoured?: boolean,
  ) => void,
  emitOuterPerimeter: (pts: Point2D[], part: PartContour) => void = (pts, p) =>
    pushSegment('perimeter', pts, p),
) {
  if (attachments.length === 0) {
    emitOuterPerimeter(arcPts, part);
    return;
  }

  const byVertex = new Map<number, HoleAttachment[]>();
  const byEdge = new Map<number, HoleAttachment[]>();
  for (const att of attachments) {
    const map = att.customOuterPt ? byEdge : byVertex;
    const list = map.get(att.arcPos) ?? [];
    list.push(att);
    map.set(att.arcPos, list);
  }
  for (const list of byVertex.values()) {
    list.sort((a, b) => a.distMm - b.distMm);
  }

  const emitHole = (anchorPt: Point2D, att: HoleAttachment) => {
    const hLen = att.holePts.length;
    const hEntry = att.holePts[att.holeVertexIdx];
    pushSegment('slit', [anchorPt, hEntry], part);
    const holeLoop: Point2D[] = [];
    for (let m = 0; m <= hLen; m++) {
      holeLoop.push(att.holePts[(att.holeVertexIdx + m) % hLen]);
    }
    if (att.children && att.children.length > 0) {
      emitArcWithHoleSlits(holeLoop, att.children, part, pushSegment, (pts, p) =>
        pushSegment('perimeter', pts, p),
      );
    } else {
      pushSegment('perimeter', holeLoop, part);
    }
    pushSegment('slit', [hEntry, anchorPt], part);
  };

  let currentArc: Point2D[] = [];
  for (let k = 0; k < arcPts.length; k++) {
    const pt = arcPts[k];
    currentArc.push(pt);
    const here = byVertex.get(k);
    if (here && here.length > 0) {
      if (currentArc.length >= 2) {
        emitOuterPerimeter(currentArc, part);
      }
      for (const att of here) emitHole(pt, att);
      currentArc = [pt];
    }

    const edgeAtts = byEdge.get(k);
    if (edgeAtts && edgeAtts.length > 0 && k < arcPts.length - 1) {
      const nextPt = arcPts[k + 1];
      edgeAtts.sort(
        (a, b) => dist(pt, a.customOuterPt!) - dist(pt, b.customOuterPt!),
      );
      for (const att of edgeAtts) {
        const mid = att.customOuterPt!;
        currentArc.push(mid);
        if (currentArc.length >= 2) {
          emitOuterPerimeter(currentArc, part);
        }
        emitHole(mid, att);
        currentArc = [mid];
      }
      void nextPt;
    }
  }
  if (currentArc.length >= 2) {
    emitOuterPerimeter(currentArc, part);
  }
}

function sliceClosedArcIndices(n: number, startIdx: number, endIdx: number, forward: boolean): number[] {
  const out: number[] = [startIdx];
  let curr = startIdx;
  const step = forward ? 1 : -1;
  let guard = 0;
  while (curr !== endIdx && guard < n + 1) {
    curr = (curr + step + n) % n;
    out.push(curr);
    guard++;
  }
  return out;
}

/** Build the complete continuous hot-wire toolpath from current part order & transforms */
export function computeToolpath(
  parts: PartContour[],
  settings: MachineSettings,
  allowDetours = true,
): ComputedToolpath {
  const ordered = [...parts].sort((a, b) => a.order - b.order);
  const startFallback = getStartAnchor(settings.startEdge, settings.bedWidth, settings.bedHeight);

  if (ordered.length === 0) {
    return {
      segments: [],
      polyline: [startFallback],
      cumulativeDist: [0],
      startPoint: startFallback,
      endPoint: startFallback,
      totalLengthMm: 0,
      cutLengthMm: 0,
      bridgeLengthMm: 0,
      leadInLengthMm: 0,
      returnLengthMm: 0,
      partReports: [],
      sharpEntryCount: 0,
      detourCount: 0,
      unroutedTravelCount: 0,
      totalParts: 0,
      holeCount: 0,
      estimatedTimeSec: 0,
    };
  }

  const kerfOffsetMm = Math.max(0, settings.kerfWidthMm || 0) * 0.5;
  const worldMap = new Map<string, Point2D[]>();
  const holesMap = new Map<string, Point2D[][]>();
  const centerMap = new Map<string, Point2D>();
  const cogMap = new Map<string, Point2D>();
  const cutPartMap = new Map<string, PartContour>();
  const origCornerMap = new Map<string, Map<number, number>>();
  const partMap = new Map(ordered.map((part) => [part.id, part]));
  const obstacles: ObstaclePoly[] = [];
  let holeCount = 0;

  for (const p of ordered) {
    const rawPts = getWorldPoints(p);
    const rawHoles = getWorldHoles(p);
    holeCount += rawHoles.length;

    let cutPts = rawPts;
    let cutHoles = rawHoles;
    let cutPart = p;

    if (kerfOffsetMm > 1e-4) {
      const outerOff = offsetClosedContour(rawPts, kerfOffsetMm);
      cutPts = outerOff.points;
      const idxMap = outerOff.vertexIndexMap;
      const reverseMap = new Map<number, number>();
      for (let origIdx = 0; origIdx < idxMap.length; origIdx++) {
        const mappedIdx = idxMap[origIdx];
        if (!reverseMap.has(mappedIdx)) reverseMap.set(mappedIdx, origIdx);
      }
      origCornerMap.set(p.id, reverseMap);

      const mappedCorners = [];
      const seenCutIdx = new Set<number>();
      for (const c of p.corners) {
        const mappedIdx = idxMap[c.index] ?? Math.min(cutPts.length - 1, c.index);
        if (seenCutIdx.has(mappedIdx)) continue;
        seenCutIdx.add(mappedIdx);
        mappedCorners.push({ ...c, index: mappedIdx });
      }
      cutPart = {
        ...p,
        pinnedEntryCornerIndex:
          p.pinnedEntryCornerIndex !== null
            ? (idxMap[p.pinnedEntryCornerIndex] ?? Math.min(cutPts.length - 1, p.pinnedEntryCornerIndex))
            : null,
        pinnedExitCornerIndex:
          p.pinnedExitCornerIndex !== null
            ? (idxMap[p.pinnedExitCornerIndex] ?? Math.min(cutPts.length - 1, p.pinnedExitCornerIndex))
            : null,
        corners: mappedCorners,
      };
      cutHoles = rawHoles.map((h) => offsetClosedContour(h, -kerfOffsetMm).points);
    }

    worldMap.set(p.id, cutPts);
    holesMap.set(p.id, cutHoles);
    cutPartMap.set(p.id, cutPart);
    centerMap.set(p.id, { x: p.transform.x, y: p.transform.y });
    cogMap.set(p.id, getPartCenterOfGravity(p));
    obstacles.push({ id: p.id, pts: cutPts, bb: getBoundingBox(cutPts) });
  }

  const mapOrigCornerIdx = (partId: string, cutIdx: number, fallbackMax: number): number => {
    const rev = origCornerMap.get(partId);
    if (!rev) return cutIdx;
    return rev.get(cutIdx) ?? Math.min(Math.max(0, fallbackMax), cutIdx);
  };

  const segments: ToolpathSegment[] = [];
  const partReports: PartPathReport[] = [];
  let unroutedTravelCount = 0;
  let pathBlocked = false;

  let cursor = getStartAnchor(
    settings.startEdge,
    settings.bedWidth,
    settings.bedHeight,
    centerMap.get(ordered[0].id),
  );
  const trueStartPoint = { ...cursor };
  let totalDist = 0;

  const pushSegment = (
    kind: ToolpathSegment['kind'],
    pts: Point2D[],
    part?: PartContour,
    detoured = false,
  ) => {
    if (pathBlocked || pts.length < 2) return;
    const len = polylineLength(pts);
    if (len < 1e-4) return;
    segments.push({
      kind,
      points: pts,
      lengthMm: len,
      startDistMm: totalDist,
      endDistMm: totalDist + len,
      partId: part?.id,
      partName: part?.name,
      detoured,
    });
    totalDist += len;
    cursor = { ...pts[pts.length - 1] };
  };

  const bridgeCache = new Map<string, { points: Point2D[] | null; detoured: boolean }>();
  const getCachedBridge = (fromPt: Point2D, toPt: Point2D) => {
    const key = `${fromPt.x.toFixed(1)},${fromPt.y.toFixed(1)}->${toPt.x.toFixed(1)},${toPt.y.toFixed(1)}`;
    let hit = bridgeCache.get(key);
    if (!hit) {
      hit = routeSafeBridge(
        fromPt,
        toPt,
        obstacles,
        settings.bedWidth,
        settings.bedHeight,
        settings.clearanceMm,
      );
      bridgeCache.set(key, hit);
    }
    return hit;
  };

  const getCustomTravelWaypoints = (fromPartId: string | undefined, toPartId: string) =>
    fromPartId ? partMap.get(fromPartId)?.customTravelRoutes?.[toPartId] ?? [] : [];

  const computePolygonVertexOutwardDir = (poly: Point2D[], idx: number): Point2D => {
    const n = poly.length;
    if (n < 3) return { x: 0, y: 1 };
    const areaSign = signedPolygonArea(poly) >= 0 ? 1 : -1;
    const prev = poly[(idx - 1 + n) % n];
    const curr = poly[idx];
    const next = poly[(idx + 1) % n];
    const u1 = normalizeVec({ x: curr.x - prev.x, y: curr.y - prev.y });
    const u2 = normalizeVec({ x: next.x - curr.x, y: next.y - curr.y });
    const n1 = { x: areaSign * u1.y, y: -areaSign * u1.x };
    const n2 = { x: areaSign * u2.y, y: -areaSign * u2.x };
    const sumLen = Math.hypot(n1.x + n2.x, n1.y + n2.y);
    if (sumLen < 1e-4) return u1;
    return { x: (n1.x + n2.x) / sumLen, y: (n1.y + n2.y) / sumLen };
  };

  const computeEdgeOutwardDir = (poly: Point2D[], edgeIdx: number): Point2D => {
    const n = poly.length;
    if (n < 3) return { x: 0, y: 1 };
    const areaSign = signedPolygonArea(poly) >= 0 ? 1 : -1;
    const a = poly[edgeIdx];
    const b = poly[(edgeIdx + 1) % n];
    const u = normalizeVec({ x: b.x - a.x, y: b.y - a.y });
    return { x: areaSign * u.y, y: -areaSign * u.x };
  };

  const resolveLeadInApproach = (
    partId: string,
    entryPt: Point2D,
    outDir: Point2D,
  ): Point2D | null => {
    const rampMm = Math.max(0, settings.leadInRampMm || 0);
    if (rampMm <= 1e-4) return null;

    for (const scale of [1, 0.6, 0.3]) {
      const d = rampMm * scale;
      if (d < 0.5) continue;
      const cand: Point2D = {
        x: entryPt.x + outDir.x * d,
        y: entryPt.y + outDir.y * d,
      };
      if (
        cand.x < 1 ||
        cand.x > settings.bedWidth - 1 ||
        cand.y < 1 ||
        cand.y > settings.bedHeight - 1
      ) {
        continue;
      }

      let blocked = false;
      for (const obs of obstacles) {
        if (isPointInPolygon(cand, obs.pts)) {
          blocked = true;
          break;
        }
        if (segmentCrossesPolygonInterior(cand, entryPt, obs.pts, obs.bb)) {
          blocked = true;
          break;
        }
        if (obs.id !== partId) {
          const minPad = 0.8;
          if (
            cand.x >= obs.bb.minX - minPad &&
            cand.x <= obs.bb.maxX + minPad &&
            cand.y >= obs.bb.minY - minPad &&
            cand.y <= obs.bb.maxY + minPad
          ) {
            for (let i = 0; i < obs.pts.length; i++) {
              if (pointToSegmentDist(cand, obs.pts[i], obs.pts[(i + 1) % obs.pts.length]) < minPad) {
                blocked = true;
                break;
              }
            }
          }
        }
        if (blocked) break;
      }

      if (!blocked) return cand;
    }
    return null;
  };

  const pushTravelSegment = (
    kind: 'lead_in' | 'bridge' | 'return',
    target: Point2D,
    part?: PartContour,
    customWaypoints: Point2D[] = [],
  ): boolean => {
    if (pathBlocked) return false;
    if (dist(cursor, target) < 1e-4 && customWaypoints.length === 0) return true;
    if (allowDetours) {
      const routePoints = [{ ...cursor }];
      const destinations = [...customWaypoints, target];
      let routeCursor = cursor;
      let detoured = false;
      for (const destination of destinations) {
        if (dist(routeCursor, destination) < 1e-4) continue;
        const routed = getCachedBridge(routeCursor, destination);
        if (!routed.points) {
          unroutedTravelCount++;
          pathBlocked = true;
          segments.push({
            kind,
            points: [],
            lengthMm: 0,
            startDistMm: totalDist,
            endDistMm: totalDist,
            partId: part?.id,
            partName: part?.name,
            blocked: true,
          });
          return false;
        }
        routePoints.push(...routed.points.slice(1));
        routeCursor = destination;
        detoured ||= routed.detoured;
      }
      pushSegment(kind, routePoints, part, detoured);
    } else {
      pushSegment(kind, [cursor, ...customWaypoints, target], part, false);
    }
    return true;
  };

  const pushEntryTravelWithRamp = (
    kind: 'lead_in' | 'bridge',
    target: Point2D,
    part: PartContour,
    outDir: Point2D,
    customWaypoints: Point2D[] = [],
  ): boolean => {
    const approachPt = resolveLeadInApproach(part.id, target, outDir);
    if (!approachPt) {
      return pushTravelSegment(kind, target, part, customWaypoints);
    }
    if (!pushTravelSegment(kind, approachPt, part, customWaypoints)) {
      return false;
    }
    pushSegment('lead_in', [approachPt, target], part, false);
    return true;
  };

  const emittedLoops: Array<{ partId: string; pts: Point2D[]; bb: BoundingBox }> = [];

  const emitOuterPerimeter = (
    arcPts: Point2D[],
    part: PartContour,
    emitFn: typeof pushSegment = pushSegment,
  ) => {
    if (!allowDetours || settings.cornerLoopMode === 'none' || arcPts.length < 3) {
      emitFn('perimeter', arcPts, part);
      return;
    }
    const outerPoly = worldMap.get(part.id)!;
    const wHoles = holesMap.get(part.id)!;
    let currentRun: Point2D[] = [arcPts[0]];
    for (let k = 1; k < arcPts.length - 1; k++) {
      const prevPt = arcPts[k - 1];
      const currPt = arcPts[k];
      const nextPt = arcPts[k + 1];
      const loopPts = buildCornerLoopPoints(
        prevPt,
        currPt,
        nextPt,
        outerPoly,
        wHoles,
        part.id,
        obstacles,
        settings,
        emittedLoops,
      );
      currentRun.push(currPt);
      if (loopPts) {
        emitFn('perimeter', currentRun, part);
        emitFn('loop', loopPts, part);
        emittedLoops.push({ partId: part.id, pts: loopPts, bb: getBoundingBox(loopPts) });
        currentRun = [currPt];
      }
    }
    currentRun.push(arcPts[arcPts.length - 1]);
    emitFn('perimeter', currentRun, part);
  };

  /** Emit a complete 1-point part starting/finishing at its highest point with vertical hole slits from above */
  const emitCompleteSinglePart = (
    part: PartContour,
    orderIdx: number,
    nextTarget: Point2D | null,
    isFirst: boolean,
    previousPartId?: string,
  ) => {
    if (pathBlocked) return;
    const wPts = worldMap.get(part.id)!;
    const wHoles = holesMap.get(part.id)!;
    const cutPart = cutPartMap.get(part.id)!;

    const ch = chooseBestSingleCorner(cutPart, wPts, cursor, nextTarget, settings.respectPinnedCorners);
    const entryPt = wPts[ch.entryIdx];
    const outDir = computePolygonVertexOutwardDir(wPts, ch.entryIdx);

    if (
      !pushEntryTravelWithRamp(
        isFirst ? 'lead_in' : 'bridge',
        entryPt,
        cutPart,
        outDir,
        getCustomTravelWaypoints(previousPartId, part.id),
      )
    ) {
      return;
    }

    // Reorder closed loop starting and ending at the highest entry/exit point
    const n = wPts.length;
    const loop: Point2D[] = [];
    for (let k = 0; k <= n; k++) {
      loop.push(wPts[(ch.entryIdx + k) % n]);
    }

    if (allowDetours && wHoles.length > 0) {
      const allHoleIndices = wHoles.map((_, idx) => idx);
      const attachments = computeVerticalHoleAttachments(wPts, wHoles, allHoleIndices, loop);
      emitArcWithHoleSlits(loop, attachments, cutPart, pushSegment, emitOuterPerimeter);
    } else {
      emitOuterPerimeter(loop, cutPart);
    }

    const holePerimeter = wHoles.reduce((s, h) => s + polygonPerimeter(h), 0);
    const origEntryIdx = mapOrigCornerIdx(part.id, ch.entryIdx, part.localPoints.length - 1);
    partReports.push({
      partId: part.id,
      partName: part.name,
      order: orderIdx,
      entryCornerIndex: origEntryIdx,
      exitCornerIndex: origEntryIdx,
      entryStatus: ch.status,
      entryPoint: entryPt,
      exitPoint: entryPt,
      centerOfGravity: cogMap.get(part.id)!,
      turnAngleDeg: ch.turnAngleDeg,
      perimeterMm: polygonPerimeter(wPts) + holePerimeter,
    });
  };

  if (settings.cutStrategy === 'split_pass' && ordered.length >= 1) {
    // Hybrid loop-aware Shortest Path pass:
    // - Pick the optimal prefix length `k` (0..n) of "stem" parts to split by routed
    //   travel distance, including detours and the return-to-start leg:
    //   * Forward pass cuts the outer/right half (vertical strip) or top half (horizontal row)
    //     of each stem part `0..k-1`.
    //   * Remaining parts `k..n-1` are cut completely in ONE point (no extra burn marks on
    //     holed parts, and direct loop closure back to the stem end with no backtracking!).
    //   * Return pass cuts the exact complementary left/home half of stem parts `k-1..0`.
    let minCX = Infinity;
    let maxCX = -Infinity;
    let minCY = Infinity;
    let maxCY = -Infinity;
    for (const p of ordered) {
      if (p.transform.x < minCX) minCX = p.transform.x;
      if (p.transform.x > maxCX) maxCX = p.transform.x;
      if (p.transform.y < minCY) minCY = p.transform.y;
      if (p.transform.y > maxCY) maxCY = p.transform.y;
    }
    const isVertical = maxCY - minCY >= maxCX - minCX;
    const n = ordered.length;

    const runSplitPassWithK = (stemCount: number, emitToOutput: boolean, withDetours: boolean): number => {
      const savedSegmentsLen = segments.length;
      const savedReportsLen = partReports.length;
      const savedTotalDist = totalDist;
      const savedCursor = cursor;

      let localTravel = 0;
      let localCursor = { ...trueStartPoint };
      let localRouteFailed = false;
      const localEmit = (
        kind: ToolpathSegment['kind'],
        pts: Point2D[],
        part?: PartContour,
        detoured = false,
      ) => {
        if (localRouteFailed || (emitToOutput && pathBlocked)) return;
        if (emitToOutput) {
          pushSegment(kind, pts, part, detoured);
          localCursor = cursor;
        } else {
          if (kind === 'lead_in' || kind === 'bridge' || kind === 'return') {
            for (let sIdx = 1; sIdx < pts.length; sIdx++) {
              localTravel += dist(pts[sIdx - 1], pts[sIdx]);
            }
          }
          if (pts.length > 0) localCursor = { ...pts[pts.length - 1] };
        }
      };

      const localTravelTo = (
        kind: 'lead_in' | 'bridge' | 'return',
        target: Point2D,
        part?: PartContour,
        customWaypoints: Point2D[] = [],
      ) => {
        if (localRouteFailed || (dist(localCursor, target) < 1e-4 && customWaypoints.length === 0)) return;
        if (withDetours) {
          const routePoints = [{ ...localCursor }];
          const destinations = [...customWaypoints, target];
          let routeCursor = localCursor;
          let detoured = false;
          for (const destination of destinations) {
            if (dist(routeCursor, destination) < 1e-4) continue;
            const routed = getCachedBridge(routeCursor, destination);
            if (!routed.points) {
              localRouteFailed = true;
              if (emitToOutput) {
                unroutedTravelCount++;
                pathBlocked = true;
                segments.push({
                  kind,
                  points: [],
                  lengthMm: 0,
                  startDistMm: totalDist,
                  endDistMm: totalDist,
                  partId: part?.id,
                  partName: part?.name,
                  blocked: true,
                });
              }
              return;
            }
            routePoints.push(...routed.points.slice(1));
            routeCursor = destination;
            detoured ||= routed.detoured;
          }
          localEmit(kind, routePoints, part, detoured);
        } else {
          localEmit(kind, [localCursor, ...customWaypoints, target], part, false);
        }
      };

      const localTravelToEntry = (
        kind: 'lead_in' | 'bridge',
        part: PartContour,
        target: Point2D,
        outDir: Point2D,
        customWaypoints: Point2D[] = [],
      ) => {
        const approachPt = resolveLeadInApproach(part.id, target, outDir);
        if (!approachPt) {
          localTravelTo(kind, target, part, customWaypoints);
          return;
        }
        localTravelTo(kind, approachPt, part, customWaypoints);
        if (localRouteFailed) return;
        localEmit('lead_in', [approachPt, target], part, false);
      };

      const choices: CornerChoice[] = [];
      const forwardDirs: boolean[] = [];
      const remainingHolesByPart = new Map<string, number[]>();

      // 1. Forward pass along the split stem parts (0 .. stemCount - 1)
      for (let i = 0; i < stemCount; i++) {
        const part = ordered[i];
        const cutPart = cutPartMap.get(part.id)!;
        const wPts = worldMap.get(part.id)!;
        const wHoles = holesMap.get(part.id)!;
        const prevRef = i === 0 ? trueStartPoint : localCursor;
        const nextCenter =
          i === stemCount - 1 && stemCount < n
            ? centerMap.get(ordered[stemCount].id)!
            : i < n - 1
              ? centerMap.get(ordered[i + 1].id)!
              : isVertical
                ? { x: centerMap.get(part.id)?.x ?? 0, y: settings.bedHeight }
                : { x: settings.bedWidth, y: centerMap.get(part.id)?.y ?? 0 };
        const ch = chooseSplitCorners(cutPart, wPts, prevRef, nextCenter, settings.respectPinnedCorners);
        choices.push(ch);

        const entryPt = wPts[ch.entryIdx];
        const outDir = computePolygonVertexOutwardDir(wPts, ch.entryIdx);
        localTravelToEntry(
          i === 0 ? 'lead_in' : 'bridge',
          cutPart,
          entryPt,
          outDir,
          getCustomTravelWaypoints(i > 0 ? ordered[i - 1].id : undefined, part.id),
        );
        if (localRouteFailed) break;

        if (ch.entryIdx === ch.exitIdx) {
          const np = wPts.length;
          const fwdIndices: number[] = [];
          for (let m = 0; m <= np; m++) {
            fwdIndices.push((ch.entryIdx + m) % np);
          }
          const fwdArc = fwdIndices.map((idx) => wPts[idx]);
          forwardDirs.push(true);

          if (emitToOutput && withDetours && wHoles.length === 1) {
            const { holeVertexIdx } = chooseBestHoleFirstEntry(
              cutPart,
              wPts,
              wHoles,
              localCursor,
              nextCenter,
              settings.respectPinnedCorners,
            );
            const hole = wHoles[0];
            const holeEntry = hole[holeVertexIdx];
            localEmit('slit', [entryPt, holeEntry], cutPart);
            const holeLoop: Point2D[] = [];
            for (let m = 0; m <= hole.length; m++) {
              holeLoop.push(hole[(holeVertexIdx + m) % hole.length]);
            }
            localEmit('perimeter', holeLoop, cutPart);
            localEmit('slit', [holeEntry, entryPt], cutPart);
            emitOuterPerimeter(fwdArc, cutPart, localEmit);
            remainingHolesByPart.set(part.id, []);
          } else if (emitToOutput && withDetours && wHoles.length > 0) {
            const allHoles = wHoles.map((_, h) => h);
            const fwdAtt = computeHoleAttachmentsForArc(cutPart, wPts, wHoles, allHoles, fwdArc, fwdIndices, true);
            emitArcWithHoleSlits(fwdArc, fwdAtt, cutPart, localEmit, (pts, p) => emitOuterPerimeter(pts, p, localEmit));
            remainingHolesByPart.set(part.id, []);
          } else if (emitToOutput) {
            emitOuterPerimeter(fwdArc, cutPart, localEmit);
          } else {
            localEmit('perimeter', fwdArc, cutPart);
          }
        } else {
          // Pick the outer/right arc on vertical strips, or lower arc on horizontal rows (so top edge is cut last on return)
          const idxFwd = sliceClosedArcIndices(wPts.length, ch.entryIdx, ch.exitIdx, true);
          const idxBwd = sliceClosedArcIndices(wPts.length, ch.entryIdx, ch.exitIdx, false);
          const arcFwd = idxFwd.map((idx) => wPts[idx]);
          const arcBwd = idxBwd.map((idx) => wPts[idx]);
          const metricFwd =
            arcFwd.reduce((s, p) => s + (isVertical ? p.x : -p.y), 0) / arcFwd.length;
          const metricBwd =
            arcBwd.reduce((s, p) => s + (isVertical ? p.x : -p.y), 0) / arcBwd.length;
          const takeFwd = metricFwd >= metricBwd;
          forwardDirs.push(takeFwd);
          const fwdIndices = takeFwd ? idxFwd : idxBwd;
          const fwdArc = takeFwd ? arcFwd : arcBwd;

          if (emitToOutput && withDetours && wHoles.length > 0) {
            const retIndices = sliceClosedArcIndices(wPts.length, ch.exitIdx, ch.entryIdx, takeFwd);
            const fwdSet = new Set(fwdIndices);
            const fwdHoles: number[] = [];
            const retHoles: number[] = [];

            for (let h = 0; h < wHoles.length; h++) {
              const hole = wHoles[h];
              let minFwd = Infinity;
              let minRet = Infinity;
              for (const hv of hole) {
                for (const ti of fwdIndices) {
                  const d = dist(hv, wPts[ti]);
                  if (d < minFwd) minFwd = d;
                }
                for (const bi of retIndices) {
                  if (fwdSet.has(bi)) continue;
                  const d = dist(hv, wPts[bi]);
                  if (d < minRet) minRet = d;
                }
              }
              if (minFwd <= minRet) fwdHoles.push(h);
              else retHoles.push(h);
            }

            const fwdAtt = computeHoleAttachmentsForArc(cutPart, wPts, wHoles, fwdHoles, fwdArc, fwdIndices, true);
            emitArcWithHoleSlits(fwdArc, fwdAtt, cutPart, localEmit, (pts, p) => emitOuterPerimeter(pts, p, localEmit));
            remainingHolesByPart.set(part.id, retHoles);
          } else if (emitToOutput) {
            emitOuterPerimeter(fwdArc, cutPart, localEmit);
          } else {
            localEmit('perimeter', fwdArc, cutPart);
          }
        }

        if (emitToOutput) {
          const holePerimeter = wHoles.reduce((s, h) => s + polygonPerimeter(h), 0);
          partReports.push({
            partId: part.id,
            partName: part.name,
            order: i,
            entryCornerIndex: mapOrigCornerIdx(part.id, ch.entryIdx, part.localPoints.length - 1),
            exitCornerIndex: mapOrigCornerIdx(part.id, ch.exitIdx, part.localPoints.length - 1),
            entryStatus: ch.status,
            entryPoint: wPts[ch.entryIdx],
            exitPoint: wPts[ch.exitIdx],
            centerOfGravity: cogMap.get(part.id)!,
            turnAngleDeg: ch.turnAngleDeg,
            perimeterMm: polygonPerimeter(wPts) + holePerimeter,
          });
        }
      }

      // 2. Complete 1-point loop for remaining parts (stemCount .. n - 1)
      for (let i = stemCount; i < n; i++) {
        if (localRouteFailed) break;
        const part = ordered[i];
        const cutPart = cutPartMap.get(part.id)!;
        const nextTarget =
          i < n - 1
            ? centerMap.get(ordered[i + 1].id)!
            : stemCount > 0 && choices[stemCount - 1]
              ? worldMap.get(ordered[stemCount - 1].id)![choices[stemCount - 1].exitIdx]
              : settings.returnToStart
                ? trueStartPoint
                : null;
        if (emitToOutput) {
          emitCompleteSinglePart(part, i, nextTarget, i === 0, i > 0 ? ordered[i - 1].id : undefined);
          localCursor = cursor;
        } else {
          const wPts = worldMap.get(part.id)!;
          const wHoles = holesMap.get(part.id)!;
          if (withDetours && wHoles.length === 1) {
            const { choice: ch, customOuterPt, edgeStartIdx } = chooseBestHoleFirstEntry(
              cutPart,
              wPts,
              wHoles,
              localCursor,
              nextTarget,
              settings.respectPinnedCorners,
            );
            const pt = customOuterPt ?? wPts[ch.entryIdx];
            const outDir =
              customOuterPt && edgeStartIdx !== undefined
                ? computeEdgeOutwardDir(wPts, edgeStartIdx)
                : computePolygonVertexOutwardDir(wPts, ch.entryIdx);
            localTravelToEntry(
              i === 0 ? 'lead_in' : 'bridge',
              cutPart,
              pt,
              outDir,
              getCustomTravelWaypoints(i > 0 ? ordered[i - 1].id : undefined, part.id),
            );
            if (localRouteFailed) break;
            localCursor = { ...pt };
          } else {
            const ch = chooseBestSingleCorner(cutPart, wPts, localCursor, nextTarget, settings.respectPinnedCorners);
            const pt = wPts[ch.entryIdx];
            const outDir = computePolygonVertexOutwardDir(wPts, ch.entryIdx);
            localTravelToEntry(
              i === 0 ? 'lead_in' : 'bridge',
              cutPart,
              pt,
              outDir,
              getCustomTravelWaypoints(i > 0 ? ordered[i - 1].id : undefined, part.id),
            );
            if (localRouteFailed) break;
            localCursor = { ...pt };
          }
        }
      }

      // 3. Return pass along the split stem parts (stemCount - 1 .. 0)
      for (let i = stemCount - 1; i >= 0; i--) {
        if (localRouteFailed) break;
        const ch = choices[i];
        if (ch.entryIdx === ch.exitIdx) {
          continue;
        }
        const part = ordered[i];
        const cutPart = cutPartMap.get(part.id)!;
        const wPts = worldMap.get(part.id)!;
        const wHoles = holesMap.get(part.id)!;
        const takeFwd = forwardDirs[i];
        const exitPt = wPts[ch.exitIdx];
        const exitOutDir = computePolygonVertexOutwardDir(wPts, ch.exitIdx);

        const previousPartId =
          i === stemCount - 1
            ? stemCount < n
              ? ordered[stemCount].id
              : undefined
            : ordered[i + 1].id;
        localTravelToEntry(
          'bridge',
          cutPart,
          exitPt,
          exitOutDir,
          getCustomTravelWaypoints(previousPartId, part.id),
        );
        if (localRouteFailed) break;

        const retIndices = sliceClosedArcIndices(wPts.length, ch.exitIdx, ch.entryIdx, takeFwd);
        const returnArc = retIndices.map((idx) => wPts[idx]);

        const retHoles = remainingHolesByPart.get(part.id) ?? [];
        if (emitToOutput && withDetours && retHoles.length > 0) {
          const retAtt = computeHoleAttachmentsForArc(cutPart, wPts, wHoles, retHoles, returnArc, retIndices, true);
          emitArcWithHoleSlits(returnArc, retAtt, cutPart, localEmit, (pts, p) => emitOuterPerimeter(pts, p, localEmit));
        } else if (emitToOutput) {
          emitOuterPerimeter(returnArc, cutPart, localEmit);
        } else {
          localEmit('perimeter', returnArc, cutPart);
        }
      }

      if (!emitToOutput && settings.returnToStart) {
        localTravelTo('return', trueStartPoint);
      }

      // Ensure dry-run leaves global toolpath state completely untouched
      if (!emitToOutput) {
        segments.length = savedSegmentsLen;
        partReports.length = savedReportsLen;
        totalDist = savedTotalDist;
        cursor = savedCursor;
      }

      return localRouteFailed ? Infinity : localTravel;
    };

    // All split depths cut the same perimeter length, so compare their complete travel,
    // including the return to the start. Sample key depths during fast optimization sweeps.
    let minPinnedStemCount = 0;
    if (settings.respectPinnedCorners) {
      ordered.forEach((part, index) => {
        if (
          part.pinnedExitCornerIndex !== null &&
          part.pinnedExitCornerIndex < worldMap.get(part.id)!.length
        ) {
          minPinnedStemCount = Math.max(minPinnedStemCount, index + 1);
        }
      });
    }

    let bestK = Math.max(minPinnedStemCount, n - 1);
    let bestKScore = Infinity;
    const kCandidates: number[] = allowDetours || n <= 2
      ? Array.from({ length: n - minPinnedStemCount + 1 }, (_, offset) => minPinnedStemCount + offset)
      : Array.from(
          new Set([
            minPinnedStemCount,
            Math.max(minPinnedStemCount, Math.floor(n / 2)),
            Math.max(minPinnedStemCount, n - 1),
            n,
          ]),
        );
    for (const k of kCandidates) {
      const travelLength = runSplitPassWithK(k, false, false);
      if (travelLength < bestKScore) {
        bestKScore = travelLength;
        bestK = k;
      }
    }

    runSplitPassWithK(bestK, true, allowDetours);
  } else {
    // Default & cleanest corner-to-corner strategy (Part quality):
    // Each part is cut completely one by one with 1 entry/exit point.
    for (let i = 0; i < ordered.length; i++) {
      const nextCenter =
        i < ordered.length - 1
          ? centerMap.get(ordered[i + 1].id)!
          : settings.returnToStart
            ? trueStartPoint
            : null;
      emitCompleteSinglePart(ordered[i], i, nextCenter, i === 0, i > 0 ? ordered[i - 1].id : undefined);
    }
  }

  if (settings.returnToStart) {
    pushTravelSegment('return', trueStartPoint);
  }

  // Flatten into continuous polyline + cumulative distance lookup
  const polyline: Point2D[] = [];
  const cumulativeDist: number[] = [];
  let run = 0;

  segments.forEach((seg) => {
    for (let i = 0; i < seg.points.length; i++) {
      const pt = seg.points[i];
      if (polyline.length === 0) {
        polyline.push({ ...pt });
        cumulativeDist.push(0);
      } else {
        const prev = polyline[polyline.length - 1];
        const d = dist(prev, pt);
        if (d > 1e-4) {
          run += d;
          polyline.push({ ...pt });
          cumulativeDist.push(run);
        }
      }
    }
  });

  let cutLengthMm = 0;
  let bridgeLengthMm = 0;
  let leadInLengthMm = 0;
  let returnLengthMm = 0;
  for (const s of segments) {
    if (s.kind === 'perimeter' || s.kind === 'slit' || s.kind === 'loop') cutLengthMm += s.lengthMm;
    else if (s.kind === 'bridge') bridgeLengthMm += s.lengthMm;
    else if (s.kind === 'lead_in') leadInLengthMm += s.lengthMm;
    else if (s.kind === 'return') returnLengthMm += s.lengthMm;
  }

  const sharpEntryCount = partReports.filter(
    (r) => r.entryStatus === 'sharp' || r.entryStatus === 'pinned_sharp',
  ).length;
  const detourCount = segments.filter((s) => s.detoured).length;
  const travelSec = settings.feedRateMmPerSec > 0 ? run / settings.feedRateMmPerSec : 0;

  return {
    segments,
    polyline,
    cumulativeDist,
    startPoint: trueStartPoint,
    endPoint: polyline[polyline.length - 1] ?? trueStartPoint,
    totalLengthMm: run,
    cutLengthMm,
    bridgeLengthMm,
    leadInLengthMm,
    returnLengthMm,
    partReports,
    sharpEntryCount,
    detourCount,
    unroutedTravelCount,
    totalParts: ordered.length,
    holeCount,
    estimatedTimeSec: travelSec,
  };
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
    const rawHoles = getWorldHoles(p);
    const pts = kerfOffsetMm > 1e-4 ? offsetClosedContour(rawPts, kerfOffsetMm).points : rawPts;
    const holes = kerfOffsetMm > 1e-4
      ? rawHoles.map((h) => offsetClosedContour(h, -kerfOffsetMm).points)
      : rawHoles;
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

  const overlappingPairs: OverlapPairIssue[] = [];
  for (let i = 0; i < polys.length; i++) {
    for (let j = i + 1; j < polys.length; j++) {
      if (
        polygonsOverlapOrTooClose(
          polys[i].rawPts,
          polys[i].rawBb,
          polys[j].rawPts,
          polys[j].rawBb,
          Math.max(0, settings.clearanceMm * 0.25),
        )
      ) {
        overlappingPairs.push({
          partAId: polys[i].part.id,
          partBId: polys[j].part.id,
          partAName: polys[i].part.name,
          partBName: polys[j].part.name,
        });
      }
    }
  }

  const bridgeCrossings: BridgeCrossingIssue[] = [];
  toolpath.segments.forEach((seg, segIdx) => {
    if (seg.kind !== 'bridge' && seg.kind !== 'lead_in' && seg.kind !== 'return') return;
    if (seg.points.length < 2) return;
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      for (const item of polys) {
        if (segmentCrossesPolygonInterior(a, b, item.pts, item.bb)) {
          bridgeCrossings.push({
            segmentIndex: segIdx,
            crossedPartId: item.part.id,
            crossedPartName: item.part.name,
            from: a,
            to: b,
          });
        }
      }
    }
  });

  // 1. Hard upper-part-first precedence rule
  const upperPartFirstViolations: UpperPartFirstViolation[] = [];
  for (let i = 0; i < polys.length; i++) {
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
    for (let k = 0; k + 1 < seg.points.length; k++) {
      const a = seg.points[k];
      const b = seg.points[k + 1];
      const segMinX = Math.min(a.x, b.x);
      const segMaxX = Math.max(a.x, b.x);
      const segMinY = Math.min(a.y, b.y);
      for (const item of polys) {
        if (seg.partId === item.part.id) continue;
        const finishIdx = lastSegIdxByPart.get(item.part.id) ?? -1;
        if (finishIdx >= 0 && segIdx >= finishIdx) continue;
        const underKey = `${item.part.id}:${segIdx}`;
        if (seenUnderKeys.has(underKey)) continue;

        const isTravelOrSlit =
          seg.kind === 'lead_in' ||
          seg.kind === 'bridge' ||
          seg.kind === 'return' ||
          seg.kind === 'slit';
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
      }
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

/** Fast evenly-spaced sub-polygon proxy for high-speed collision checks on smooth curves */
function simplifyLoop(pts: Point2D[], maxVerts = 18): Point2D[] {
  if (pts.length <= maxVerts) return pts;
  const out: Point2D[] = [];
  const step = pts.length / maxVerts;
  for (let i = 0; i < maxVerts; i++) {
    out.push(pts[Math.floor(i * step)]);
  }
  return out;
}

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
function computeGravityBalancePenalty(toolpath: ComputedToolpath): number {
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

function toolpathRoutingCost(toolpath: ComputedToolpath, settings?: MachineSettings): number {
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

/**
 * Width-first polygon nester that preserves vertical spread for a wide usable remnant.
 * Uses simplified proxy polygons + translated bounding boxes for fast mobile-friendly sweeps,
 * followed by exact horizontal compaction so final clearances are exact.
 */
function packUnlockedParts(
  parts: PartContour[],
  settings: MachineSettings,
): PartContour[] {
  const cloned = parts.map((p) => ({
    ...p,
    transform: { ...p.transform },
    localPoints: p.localPoints,
    localHoles: p.localHoles,
    corners: p.corners,
  }));

  const gap = Math.max(1, settings.clearanceMm + Math.max(0, settings.kerfWidthMm || 0));
  const margin = Math.max(4, Math.min(10, gap));

  const lockedItems: { pts: Point2D[]; fastPts: Point2D[]; bb: BoundingBox }[] = [];
  const unlocked: PartContour[] = [];

  for (const p of cloned) {
    if (p.locked) {
      const pts = getWorldPoints(p);
      lockedItems.push({ pts, fastPts: simplifyLoop(pts, 18), bb: getBoundingBox(pts) });
    } else {
      unlocked.push(p);
    }
  }

  // Largest bounding-box area first packs small shapes tightly into remaining cavities
  unlocked.sort((a, b) => {
    const ba = getBoundingBox(a.localPoints);
    const bb = getBoundingBox(b.localPoints);
    return bb.width * bb.height - ba.width * ba.height;
  });

  const placed: { pts: Point2D[]; fastPts: Point2D[]; bb: BoundingBox }[] = [...lockedItems];

  const isFreeExact = (candidatePts: Point2D[], candidateBb: BoundingBox) => {
    if (!isPolygonInBed(candidatePts, settings.bedWidth, settings.bedHeight, margin - 0.5)) {
      return false;
    }
    for (const other of placed) {
      if (!bboxesOverlap(candidateBb, other.bb, gap)) continue;
      if (polygonsOverlapOrTooClose(candidatePts, candidateBb, other.pts, other.bb, gap)) {
        return false;
      }
    }
    return true;
  };

  const isFreeTranslatedFast = (
    zeroFastPts: Point2D[],
    zeroBb: BoundingBox,
    cx: number,
    cy: number,
  ) => {
    const bb: BoundingBox = {
      minX: zeroBb.minX + cx,
      maxX: zeroBb.maxX + cx,
      minY: zeroBb.minY + cy,
      maxY: zeroBb.maxY + cy,
      width: zeroBb.width,
      height: zeroBb.height,
    };
    const bedPad = margin - 0.5;
    if (
      bb.minX < bedPad ||
      bb.minY < bedPad ||
      bb.maxX > settings.bedWidth - bedPad ||
      bb.maxY > settings.bedHeight - bedPad
    ) {
      return null;
    }
    let movedPts: Point2D[] | null = null;
    for (const other of placed) {
      if (!bboxesOverlap(bb, other.bb, gap)) continue;
      if (!movedPts) movedPts = zeroFastPts.map((pt) => ({ x: pt.x + cx, y: pt.y + cy }));
      if (polygonsOverlapOrTooClose(movedPts, bb, other.fastPts, other.bb)) {
        return null;
      }
    }
    return bb;
  };

  // Track current occupied material footprint anchored at (0,0)
  let usedMaxX = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxX), margin);
  let usedMaxY = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxY), margin);

  // Pick a smart angle subset per part so nesting stays fast on phones and allows 180° interlocking
  const getNestingAngles = (part: PartContour): number[] => {
    if (settings.rotationMode === 'locked') return [part.transform.rotationDeg];
    // Nearly circular parts look identical at every angle — test just 1 orientation!
    const lbb = getBoundingBox(part.localPoints);
    if (part.corners.length === 0 && Math.abs(lbb.width - lbb.height) < Math.min(lbb.width, lbb.height) * 0.08) {
      return [0];
    }
    if (settings.rotationMode === 'step90') return [0, 90, 180, 270];
    const set = new Set<number>([0, 90, 180, 270]);
    if (settings.rotationMode === 'free' || settings.rotationMode === 'step15') {
      // Favor narrowest horizontal width so parts stack tightly in vertical left columns
      let bestNarrow = 0;
      let bestWidth = Infinity;
      const fastLocal = simplifyLoop(part.localPoints, 16);
      for (let a = 0; a < 180; a += 15) {
        const rad = (a * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        let minX = Infinity;
        let maxX = -Infinity;
        for (const p of fastLocal) {
          const rx = p.x * cos - p.y * sin;
          if (rx < minX) minX = rx;
          if (rx > maxX) maxX = rx;
        }
        const width = maxX - minX;
        if (width < bestWidth) {
          bestWidth = width;
          bestNarrow = a;
        }
      }
      set.add(bestNarrow);
      set.add((bestNarrow + 180) % 360);
    }
    return Array.from(set);
  };

  // Compact horizontally without undoing the vertical spread that preserves sheet width.
  const compactTowardOrigin = (part: PartContour) => {
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const tries: [number, number][] = [[-step, 0]];
        for (const [dx, dy] of tries) {
          const testT: PartTransform = {
            ...part.transform,
            x: part.transform.x + dx,
            y: part.transform.y + dy,
          };
          const pts = getWorldPoints(part, testT);
          const bb = getBoundingBox(pts);
          if (isFreeExact(pts, bb)) {
            part.transform.x = testT.x;
            part.transform.y = testT.y;
            moved = true;
            break;
          }
        }
      }
    }
  };

  for (const p of unlocked) {
    const angles = getNestingAngles(p);
    const lbb = getBoundingBox(p.localPoints);
    const isCircular =
      p.corners.length === 0 && Math.abs(lbb.width - lbb.height) < Math.min(lbb.width, lbb.height) * 0.08;
    const flipOptions =
      settings.allowMirroring && !isCircular ? [p.transform.flipX, !p.transform.flipX] : [p.transform.flipX];

    let bestAngle = p.transform.rotationDeg;
    let bestFlipX = p.transform.flipX;
    let bestX = margin;
    let bestY = margin;
    let hasBestCandidate = false;
    let bestRightmost = Infinity;
    let bestTopmost = -Infinity;
    let bestTieBreak = Infinity;

    for (const flipX of flipOptions) {
      for (const ang of angles) {
        const zeroT: PartTransform = { ...p.transform, rotationDeg: ang, flipX, x: 0, y: 0 };
        const zeroPts = getWorldPoints(p, zeroT);
        const zeroFastPts = simplifyLoop(zeroPts, 16);
        const zeroBb = getBoundingBox(zeroPts);
        const minCenterX = margin - zeroBb.minX;
        const maxCenterX = settings.bedWidth - margin - zeroBb.maxX;
        const minCenterY = margin - zeroBb.minY;
        const maxCenterY = settings.bedHeight - margin - zeroBb.maxY;
        if (minCenterX > maxCenterX || minCenterY > maxCenterY) continue;

        // Scan full sheet height on the left columns so parts stack vertically before moving right
        const searchMaxX = Math.min(maxCenterX, Math.max(minCenterX + 40, usedMaxX - zeroBb.minX + gap + 40));
        const searchMaxY = maxCenterY;

        const stepX = Math.max(8, Math.min(16, zeroBb.width * 0.12));
        const stepY = Math.max(8, Math.min(16, zeroBb.height * 0.12));

        const candidateYs: number[] = [];
        for (let cy = minCenterY; cy <= searchMaxY; cy += stepY) candidateYs.push(cy);
        if (candidateYs[candidateYs.length - 1] !== searchMaxY) candidateYs.push(searchMaxY);

        const candidateXs: number[] = [];
        for (let cx = minCenterX; cx <= searchMaxX; cx += stepX) candidateXs.push(cx);
        if (candidateXs[candidateXs.length - 1] !== searchMaxX) candidateXs.push(searchMaxX);

        const addCandidate = (values: number[], value: number, min: number, max: number) => {
          if (value < min || value > max) return;
          if (!values.some((existing) => Math.abs(existing - value) < 0.1)) values.push(value);
        };
        for (const other of placed) {
          addCandidate(candidateXs, other.bb.maxX + gap - zeroBb.minX, minCenterX, maxCenterX);
          addCandidate(candidateXs, other.bb.minX - gap - zeroBb.maxX, minCenterX, maxCenterX);
          addCandidate(candidateXs, other.bb.minX - zeroBb.minX, minCenterX, maxCenterX);
          addCandidate(candidateXs, other.bb.maxX - zeroBb.maxX, minCenterX, maxCenterX);
        }

        for (const other of placed) {
          addCandidate(candidateYs, other.bb.maxY + gap - zeroBb.minY, minCenterY, maxCenterY);
          addCandidate(candidateYs, other.bb.minY - gap - zeroBb.maxY, minCenterY, maxCenterY);
          addCandidate(candidateYs, other.bb.minY - zeroBb.minY, minCenterY, maxCenterY);
          addCandidate(candidateYs, other.bb.maxY - zeroBb.maxY, minCenterY, maxCenterY);
        }
        candidateXs.sort((a, b) => a - b);
        candidateYs.sort((a, b) => {
          const aTopmost = Math.max(usedMaxY, zeroBb.maxY + a);
          const bTopmost = Math.max(usedMaxY, zeroBb.maxY + b);
          return bTopmost - aTopmost || a - b;
        });

        const bedPad = margin - 0.5;
        const tryCandidate = (cx: number, cy: number): boolean => {
          const bbMinX = zeroBb.minX + cx;
          const bbMaxX = zeroBb.maxX + cx;
          const bbMinY = zeroBb.minY + cy;
          const bbMaxY = zeroBb.maxY + cy;
          if (
            bbMinX < bedPad ||
            bbMinY < bedPad ||
            bbMaxX > settings.bedWidth - bedPad ||
            bbMaxY > settings.bedHeight - bedPad
          ) {
            return false;
          }
          const newMaxX = Math.max(usedMaxX, bbMaxX);
          const newMaxY = Math.max(usedMaxY, bbMaxY);
          // Prioritize the remaining sheet width, then use as much of its height as possible.
          const flipMargin = flipX !== p.transform.flipX ? 0.5 : 0;
          const rotChangeMargin = Math.abs(ang - p.transform.rotationDeg) > 0.5 ? 0.2 : 0;
          const tieBreak = bbMinY * 0.25 + bbMinX * 0.25 + flipMargin + rotChangeMargin;
          if (hasBestCandidate) {
            const narrower = bbMaxX < bestRightmost - 0.1;
            const sameWidth = Math.abs(bbMaxX - bestRightmost) <= 0.1;
            const taller = bbMaxY > bestTopmost + 0.1;
            const sameHeight = Math.abs(bbMaxY - bestTopmost) <= 0.1;
            if (
              !narrower &&
              !(sameWidth && (taller || (sameHeight && tieBreak < bestTieBreak - 1e-6)))
            ) {
              return false;
            }
          }

          const fastBb = isFreeTranslatedFast(zeroFastPts, zeroBb, cx, cy);
          if (!fastBb) return false;

          // Confirm winning candidate with full-resolution polygon geometry (zero overlaps guaranteed)
          const exactPts = zeroPts.map((pt) => ({ x: pt.x + cx, y: pt.y + cy }));
          if (!isFreeExact(exactPts, fastBb)) return false;

          hasBestCandidate = true;
          bestRightmost = bbMaxX;
          bestTopmost = bbMaxY;
          bestTieBreak = tieBreak;
          bestAngle = ang;
          bestFlipX = flipX;
          bestX = cx;
          bestY = cy;
          return true;
        };

        let foundForAngle = false;
        for (const cx of candidateXs) {
          for (const cy of candidateYs) {
            if (tryCandidate(cx, cy)) foundForAngle = true;
          }
        }

        if (placed.length < 12) {
          const alignedPositions = new Map<string, Point2D>();
          const shifts: Point2D[] = [
            { x: gap, y: 0 },
            { x: -gap, y: 0 },
            { x: 0, y: gap },
            { x: 0, y: -gap },
            { x: 0, y: 0 },
          ];

          // Sample prominent boundary vertices (extrema + sharp corners)
          const pickFeatures = (pts: Point2D[], corners: { index: number }[] = []) => {
            const feats: Point2D[] = [];
            let iMinX = 0, iMaxX = 0, iMinY = 0, iMaxY = 0;
            for (let i = 1; i < pts.length; i++) {
              if (pts[i].x < pts[iMinX].x) iMinX = i;
              if (pts[i].x > pts[iMaxX].x) iMaxX = i;
              if (pts[i].y < pts[iMinY].y) iMinY = i;
              if (pts[i].y > pts[iMaxY].y) iMaxY = i;
            }
            const idxs = new Set<number>([iMinX, iMaxX, iMinY, iMaxY]);
            for (const c of corners) {
              if (c.index < pts.length) idxs.add(c.index);
            }
            for (const idx of idxs) feats.push(pts[idx]);
            return feats;
          };

          const candFeatures = pickFeatures(zeroFastPts, p.corners);
          for (const other of placed) {
            const otherFeatures = pickFeatures(other.fastPts);
            for (const candidatePoint of candFeatures) {
              for (const occupiedPoint of otherFeatures) {
                const baseX = occupiedPoint.x - candidatePoint.x;
                const baseY = occupiedPoint.y - candidatePoint.y;
                for (const shift of shifts) {
                  const x = baseX + shift.x;
                  const y = baseY + shift.y;
                  if (x < minCenterX || x > maxCenterX || y < minCenterY || y > maxCenterY) continue;
                  if (hasBestCandidate && zeroBb.maxX + x >= bestRightmost - 0.1) continue;
                  const key = `${Math.round(x)},${Math.round(y)}`;
                  if (!alignedPositions.has(key)) {
                    alignedPositions.set(key, { x, y });
                  }
                }
              }
            }
          }

          if (alignedPositions.size > 0) {
            const sortedAlignedPositions = Array.from(alignedPositions.values()).sort((a, b) => {
              const aRightmost = Math.max(usedMaxX, zeroBb.maxX + a.x);
              const bRightmost = Math.max(usedMaxX, zeroBb.maxX + b.x);
              const aTopmost = Math.max(usedMaxY, zeroBb.maxY + a.y);
              const bTopmost = Math.max(usedMaxY, zeroBb.maxY + b.y);
              return (
                aRightmost - bRightmost ||
                bTopmost - aTopmost ||
                a.y - b.y ||
                a.x - b.x
              );
            });
            for (const candidate of sortedAlignedPositions) {
              if (tryCandidate(candidate.x, candidate.y)) foundForAngle = true;
            }
          }
        }

        if (!foundForAngle && !hasBestCandidate) {
          const fbStep = 12;
          for (let gx = minCenterX; gx <= maxCenterX; gx += fbStep) {
            for (let gy = minCenterY; gy <= maxCenterY; gy += fbStep) {
              tryCandidate(gx, gy);
            }
          }
        }
      }
    }

    if (hasBestCandidate) {
      p.transform.rotationDeg = bestAngle;
      p.transform.flipX = bestFlipX;
      p.transform.x = bestX;
      p.transform.y = bestY;
      // Fine exact slide-to-contact compaction so parts sit snugly at exact clearanceMm
      compactTowardOrigin(p);
    }

    const finalPts = getWorldPoints(p);
    const finalBb = getBoundingBox(finalPts);
    placed.push({ pts: finalPts, fastPts: simplifyLoop(finalPts, 18), bb: finalBb });
    usedMaxX = Math.max(usedMaxX, finalBb.maxX);
    usedMaxY = Math.max(usedMaxY, finalBb.maxY);
  }

  return cloned;
}

/** Nearest-neighbor + 2-opt swap ordering across part sequence with hard upper-part-first precedence */
function optimizeSequenceOrder(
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
function refinePartRotationsForBridges(
  parts: PartContour[],
  settings: MachineSettings,
): PartContour[] {
  if (settings.rotationMode === 'locked' && !settings.allowMirroring) return parts;

  const working = parts.map((p) => ({ ...p, transform: { ...p.transform } }));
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
      const flipOptions = settings.allowMirroring ? [originalFlipX, !originalFlipX] : [originalFlipX];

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
