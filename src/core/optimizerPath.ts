import type {
  BoundingBox,
  ComputedToolpath,
  CutDirection,
  EntryCornerStatus,
  MachineSettings,
  PartContour,
  PartPathReport,
  Point2D,
  StartEdge,
  ToolpathSegment,
} from '../types/cad';
import {
  computeRemnantMetrics,
  dist,
  getBoundingBox,
  getBoundingBoxFlat,
  getCachedOffsetClosedContour,
  getCandidateCorners,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygonFlat,
  normalizeVec,
  packPointsFlat,
  pointToSegmentDist,
  pointToSegmentDistSqCoords,
  polygonPerimeter,
  polylineLength,
  segmentCrossesPolygonInteriorFlat,
  segmentsIntersect,
  segmentsIntersectCoords,
  signedPolygonArea,
  transformDirection,
  transformPoint,
} from './geometry';
import { getObstacleRTree, routeSafeBridge, type ObstaclePoly } from './router';
import { BoundingBoxSpatialIndex, type FlatBoxRTree } from './spatialIndex';

export const MIN_CUT_PATH_CLEARANCE_MM = 2;

const polyFlatCache = new WeakMap<readonly Point2D[], Float64Array>();
const polyBbCache = new WeakMap<readonly Point2D[], BoundingBox>();

function getCachedPolyFlat(pts: readonly Point2D[]): Float64Array {
  let flat = polyFlatCache.get(pts);
  if (!flat) {
    flat = packPointsFlat(pts);
    polyFlatCache.set(pts, flat);
  }
  return flat;
}

function getCachedPolyBb(pts: readonly Point2D[]): BoundingBox {
  let bb = polyBbCache.get(pts);
  if (!bb) {
    const flat = getCachedPolyFlat(pts);
    bb = getBoundingBoxFlat(flat);
    polyBbCache.set(pts, bb);
  }
  return bb;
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

export const TOP_FINISH_TOLERANCE_MM = 1.5;
export const SIMILAR_MOMENT_BAND_MM = 2.0;

export type PreferredFinishSegmentKind = 'bottom_horizontal' | 'vertical' | 'none';

/**
 * Classifies whether a closing cut segment lies along the part's bottom horizontal edge
 * or along any vertical edge (within ~4.5 degrees).
 */
export function classifyFinishSegment(
  from: Point2D,
  to: Point2D,
  worldMinY: number,
  worldHeight: number,
): PreferredFinishSegmentKind {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 4) return 'none';
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  const axisTol = Math.max(0.5, len * 0.08);
  const bottomTol = Math.max(2.5, worldHeight * 0.04);
  if (absDy <= axisTol && Math.max(from.y, to.y) <= worldMinY + bottomTol) {
    return 'bottom_horizontal';
  }
  if (absDx <= axisTol) {
    return 'vertical';
  }
  return 'none';
}

function getBestClosingKindAtVertex(
  worldPts: Point2D[],
  idx: number,
  worldMinY: number,
  worldHeight: number,
): { kind: PreferredFinishSegmentKind; step: 1 | -1 } {
  const n = worldPts.length;
  if (n < 3) return { kind: 'none', step: 1 };
  const cur = worldPts[idx];
  const fwdPrev = worldPts[(idx - 1 + n) % n];
  const revPrev = worldPts[(idx + 1) % n];
  const fwdKind = classifyFinishSegment(fwdPrev, cur, worldMinY, worldHeight);
  const revKind = classifyFinishSegment(revPrev, cur, worldMinY, worldHeight);
  const rank = (k: PreferredFinishSegmentKind) =>
    k === 'bottom_horizontal' ? 2 : k === 'vertical' ? 1 : 0;
  return rank(revKind) > rank(fwdKind)
    ? { kind: revKind, step: -1 }
    : { kind: fwdKind, step: 1 };
}

/**
 * Primary rule: when a contour can finish along a bottom horizontal line or any vertical line,
 * prefer those vertices (closest sharp corner to incoming wire, bottom-horizontal over vertical).
 * Fallback rule (curves/tilted shapes without such edges): minimize horizontal gravitational
 * moment arm |Cx - Px| across the upper half (y >= midY).
 */
export function chooseBestSingleCorner(
  part: PartContour,
  worldPts: Point2D[],
  prevPt: Point2D,
  nextPt: Point2D | null,
  respectPinned: boolean,
  cogPt?: Point2D,
): CornerChoice {
  const n = worldPts.length;
  if (n === 0) {
    return { entryIdx: 0, exitIdx: 0, status: 'fallback_smooth', turnAngleDeg: 0 };
  }

  const cornerMetaByIdx = new Map(part.corners.map((c) => [c.index, c]));

  if (respectPinned && part.pinnedEntryCornerIndex !== null && part.pinnedEntryCornerIndex < n) {
    const pinnedMeta = cornerMetaByIdx.get(part.pinnedEntryCornerIndex);
    return {
      entryIdx: part.pinnedEntryCornerIndex,
      exitIdx: part.pinnedEntryCornerIndex,
      status: pinnedMeta ? 'pinned_sharp' : 'pinned_smooth',
      turnAngleDeg: pinnedMeta?.turnAngleDeg ?? 0,
    };
  }

  const cog = cogPt ?? getPartCenterOfGravity(part);
  let worldMinY = Infinity;
  let worldMaxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const y = worldPts[i].y;
    if (y < worldMinY) worldMinY = y;
    if (y > worldMaxY) worldMaxY = y;
  }
  const worldHeight = Math.max(0, worldMaxY - worldMinY);
  const midY = (worldMinY + worldMaxY) * 0.5;
  const windingSign = part.transform.flipX !== part.transform.flipY ? -1 : 1;

  // 1) Prefer finishing on a bottom horizontal edge or any vertical edge over CoG balancing.
  const preferredPool: Array<{
    idx: number;
    kind: PreferredFinishSegmentKind;
    step: 1 | -1;
  }> = [];
  for (let i = 0; i < n; i++) {
    const best = getBestClosingKindAtVertex(worldPts, i, worldMinY, worldHeight);
    if (best.kind !== 'none') {
      preferredPool.push({ idx: i, kind: best.kind, step: best.step });
    }
  }

  if (preferredPool.length > 0) {
    let bestIdx = preferredPool[0].idx;
    let bestTurn = cornerMetaByIdx.get(bestIdx)?.turnAngleDeg ?? 0;
    let bestIsSharp = cornerMetaByIdx.get(bestIdx)?.isSharp ?? false;
    let bestScore = Infinity;

    for (const cand of preferredPool) {
      const { idx, kind, step } = cand;
      const pt = worldPts[idx];
      const meta = cornerMetaByIdx.get(idx);
      const isSharp = meta?.isSharp ?? false;
      const dPrev = dist(prevPt, pt);
      const dNext = nextPt ? dist(pt, nextPt) : 0;

      const prevV = worldPts[(idx - 1 + n) % n];
      const nextV = worldPts[(idx + 1) % n];
      const cross =
        (pt.x - prevV.x) * (nextV.y - pt.y) - (pt.y - prevV.y) * (nextV.x - pt.x);
      const isConcave = cross * windingSign < -1e-2;

      const firstNext = worldPts[(idx + step + n) % n];
      const firstDir = normalizeVec({ x: firstNext.x - pt.x, y: firstNext.y - pt.y });
      const upwardStartBonus = firstDir.y > 0.5 ? -35 : 0;
      const kindBonus = kind === 'bottom_horizontal' ? -120 : -60;
      const sharpBonus = isSharp ? -50 : 0;
      const concavePenalty = isConcave ? 40 : 0;

      const score =
        kindBonus +
        sharpBonus +
        concavePenalty +
        upwardStartBonus +
        dPrev * 1.0 +
        dNext * 0.15;

      if (score < bestScore) {
        bestScore = score;
        bestIdx = idx;
        bestTurn = meta?.turnAngleDeg ?? 0;
        bestIsSharp = isSharp;
      }
    }

    return {
      entryIdx: bestIdx,
      exitIdx: bestIdx,
      status: bestIsSharp ? 'sharp' : 'fallback_smooth',
      turnAngleDeg: bestTurn,
    };
  }

  // 2) Fallback for rounded/tilted shapes without bottom-horizontal or vertical edges:
  //    evaluate existing vertices in the upper half first (y >= midY) and minimize |Cx - Px|.
  const upperIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (worldPts[i].y >= midY - 1e-3) {
      upperIndices.push(i);
    }
  }
  const basePool = upperIndices.length > 0 ? upperIndices : worldPts.map((_, i) => i);

  // Prefer vertices at or above the part's center of gravity when available
  const aboveCogPool = basePool.filter((idx) => worldPts[idx].y >= cog.y - 1e-3);
  const evalPool = aboveCogPool.length > 0 ? aboveCogPool : basePool;

  // Primary optimization criterion: minimize |Cx - Px|
  let minMoment = Infinity;
  const momentByIdx = new Map<number, number>();
  for (const idx of evalPool) {
    const m = Math.abs(cog.x - worldPts[idx].x);
    momentByIdx.set(idx, m);
    if (m < minMoment) minMoment = m;
  }

  // Keep vertices whose gravitational moments are comparable so technological suitability breaks ties
  const finalistPool = evalPool.filter(
    (idx) => (momentByIdx.get(idx) ?? Infinity) <= minMoment + SIMILAR_MOMENT_BAND_MM,
  );

  let bestIdx = finalistPool[0] ?? 0;
  let bestTurn = cornerMetaByIdx.get(bestIdx)?.turnAngleDeg ?? 0;
  let bestIsSharp = cornerMetaByIdx.get(bestIdx)?.isSharp ?? false;
  let bestScore = Infinity;

  for (const idx of finalistPool) {
    const pt = worldPts[idx];
    const meta = cornerMetaByIdx.get(idx);
    const isSharp = meta?.isSharp ?? false;
    const dPrev = dist(prevPt, pt);
    const dNext = nextPt ? dist(pt, nextPt) : 0;
    const moment = momentByIdx.get(idx) ?? Math.abs(cog.x - pt.x);
    const overhangY = Math.max(0, cog.y - pt.y);

    const prevV = worldPts[(idx - 1 + n) % n];
    const nextV = worldPts[(idx + 1) % n];
    const cross =
      (pt.x - prevV.x) * (nextV.y - pt.y) - (pt.y - prevV.y) * (nextV.x - pt.x);
    const isConcave = cross * windingSign < -1e-2;

    const outDir = meta
      ? transformDirection(meta.outwardNormal, part.transform)
      : normalizeVec({ x: pt.x - cog.x, y: pt.y - cog.y });
    const toPrev = normalizeVec({ x: prevPt.x - pt.x, y: prevPt.y - pt.y });
    const alignPrev = toPrev.x * outDir.x + toPrev.y * outDir.y;

    let alignNext = 0;
    if (nextPt) {
      const toNext = normalizeVec({ x: nextPt.x - pt.x, y: nextPt.y - pt.y });
      alignNext = toNext.x * outDir.x + toNext.y * outDir.y;
    }

    const sharpBonus = isSharp ? -35 : 0;
    const concavePenalty = isConcave ? 20 : 0;
    const alignmentPenalty = (1 - alignPrev) * 2.0 + (nextPt ? (1 - alignNext) * 0.5 : 0);
    const heightTieBreak = (worldMaxY - pt.y) * 1.5;
    const score =
      moment * 6.0 +
      overhangY * 8.0 +
      heightTieBreak +
      sharpBonus +
      concavePenalty +
      alignmentPenalty +
      dPrev * 0.25 +
      dNext * 0.05;

    if (score < bestScore) {
      bestScore = score;
      bestIdx = idx;
      bestTurn = meta?.turnAngleDeg ?? 0;
      bestIsSharp = isSharp;
    }
  }

  return {
    entryIdx: bestIdx,
    exitIdx: bestIdx,
    status: bestIsSharp ? 'sharp' : 'fallback_smooth',
    turnAngleDeg: bestTurn,
  };
}

/**
 * Evaluate both clockwise (CW) and counter-clockwise (CCW) traversal directions for a closed
 * contour starting and ending at `startIdx`, prioritizing a bottom-horizontal or vertical
 * closing segment (and cutting upward along the first edge when approaching from below).
 */
function chooseBestContourDirection(
  vertices: Point2D[],
  startIdx: number,
  cog: Point2D,
  incomingPt: Point2D,
  outgoingPt: Point2D | null,
): { loop: Point2D[]; direction: CutDirection; finishSegmentKind: PreferredFinishSegmentKind } {
  const n = vertices.length;
  if (n < 3) {
    const loop = [...vertices, ...(vertices.length > 0 ? [vertices[0]] : [])];
    return { loop, direction: 'ccw', finishSegmentKind: 'none' };
  }

  let worldMinY = Infinity;
  let worldMaxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const y = vertices[i].y;
    if (y < worldMinY) worldMinY = y;
    if (y > worldMaxY) worldMaxY = y;
  }
  const worldHeight = Math.max(0, worldMaxY - worldMinY);

  const buildLoop = (step: 1 | -1): Point2D[] => {
    const out: Point2D[] = [];
    for (let k = 0; k <= n; k++) {
      out.push(vertices[(startIdx + step * k + n * 2) % n]);
    }
    return out;
  };

  const startPt = vertices[startIdx];
  const inDir = normalizeVec({ x: startPt.x - incomingPt.x, y: startPt.y - incomingPt.y });
  const outDir = outgoingPt
    ? normalizeVec({ x: outgoingPt.x - startPt.x, y: outgoingPt.y - startPt.y })
    : null;

  const scoreDirection = (step: 1 | -1): { score: number; kind: PreferredFinishSegmentKind } => {
    const firstNext = vertices[(startIdx + step + n) % n];
    const lastPrev = vertices[(startIdx - step + n) % n];
    const firstDir = normalizeVec({ x: firstNext.x - startPt.x, y: firstNext.y - startPt.y });
    const lastDir = normalizeVec({ x: startPt.x - lastPrev.x, y: startPt.y - lastPrev.y });

    const kind = classifyFinishSegment(lastPrev, startPt, worldMinY, worldHeight);
    const kindBonus = kind === 'bottom_horizontal' ? -1000 : kind === 'vertical' ? -800 : 0;

    // When entering near the bottom or from below, prefer cutting upward first (e.g., left vertical spine)
    const upwardFirstBonus = inDir.y >= -0.15 ? firstDir.y * -40 : 0;

    // Prefer final closing segment whose midpoint stays close to Cx when neither edge is preferred
    const closingMidX = (lastPrev.x + startPt.x) * 0.5;
    const closingMomentPenalty = kind === 'none' ? Math.abs(cog.x - closingMidX) * 2.0 : 0;

    // Prefer approaching the upper closing vertex upward from below/side rather than plunging down
    const climbReward = kind === 'none' ? (startPt.y - lastPrev.y) * 0.4 : 0;

    // Prefer smooth wire entry and exit continuity to limit dwell burns
    const entryAlign = inDir.x * firstDir.x + inDir.y * firstDir.y;
    const exitAlign = outDir ? lastDir.x * outDir.x + lastDir.y * outDir.y : 0;

    return {
      score:
        kindBonus +
        upwardFirstBonus +
        closingMomentPenalty -
        climbReward -
        entryAlign * 6.0 -
        exitAlign * 4.0,
      kind,
    };
  };

  const fwd = scoreDirection(1);
  const rev = scoreDirection(-1);
  const pickRev = rev.score + 1e-4 < fwd.score;
  const chosenStep: 1 | -1 = pickRev ? -1 : 1;
  const chosenKind = pickRev ? rev.kind : fwd.kind;
  const loop = buildLoop(chosenStep);
  const area = signedPolygonArea(loop.slice(0, n));
  const direction: CutDirection = area >= 0 ? 'ccw' : 'cw';
  return { loop, direction, finishSegmentKind: chosenKind };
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
export function chooseBestHoleFirstEntry(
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

  const holeFlat = getCachedPolyFlat(hole);
  const holeLen = holeFlat.length;

  const findBestHoleVertForPoint = (oPt: Point2D) => {
    const ox = oPt.x;
    const oy = oPt.y;

    // Single zero-allocation pass picks priority rank 0 (vertical from above), 1 (above), 2 (below)
    let bestRank = 3;
    let bestDistSq = Infinity;
    let bestHv = 0;

    for (let i = 0, hv = 0; i < holeLen; i += 2, hv++) {
      const hx = holeFlat[i];
      const hy = holeFlat[i + 1];
      const dy = oy - hy;
      const dx = ox - hx;
      const absDx = dx < 0 ? -dx : dx;
      const vert = dy > 0.1 && absDx <= Math.max(1.5, dy * 0.15);
      const rank = vert ? 0 : dy >= 0 ? 1 : 2;
      const dSq = dx * dx + dy * dy;
      if (rank < bestRank || (rank === bestRank && dSq < bestDistSq)) {
        bestRank = rank;
        bestDistSq = dSq;
        bestHv = hv;
      }
    }

    if (!slitPenalizesGeometry(oPt, hole[bestHv], worldPts, holes, 0)) {
      return {
        hv: bestHv,
        d: Math.sqrt(bestDistSq),
        blocked: false,
        isVertical: bestRank === 0,
      };
    }

    const ranked = hole
      .map((hPt, hv) => {
        const dy = oy - hPt.y;
        const absDx = Math.abs(ox - hPt.x);
        return {
          hv,
          d: Math.hypot(ox - hPt.x, dy),
          vert: dy > 0.1 && absDx <= Math.max(1.5, dy * 0.15),
          above: oy >= hPt.y,
        };
      })
      .sort((a, b) => {
        if (a.vert !== b.vert) return a.vert ? -1 : 1;
        if (a.above !== b.above) return a.above ? -1 : 1;
        return a.d - b.d;
      });

    for (let r = 1; r < ranked.length; r++) {
      const cand = ranked[r];
      if (!slitPenalizesGeometry(oPt, hole[cand.hv], worldPts, holes, 0)) {
        return { hv: cand.hv, d: cand.d, blocked: false, isVertical: cand.vert };
      }
    }
    return {
      hv: ranked[0]?.hv ?? 0,
      d: ranked[0]?.d ?? 0,
      blocked: true,
      isVertical: ranked[0]?.vert ?? false,
    };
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
    isVertical: boolean;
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
    const { hv, d: wallDist, blocked, isVertical } = findBestHoleVertForPoint(pt);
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
      isVertical,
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

  const holeBb = getCachedPolyBb(hole);
  const maxProjDist = minVertSlit - 4.0;
  if (maxProjDist > 0) {
    for (let i = 0; i < nOut; i++) {
      const a = worldPts[i];
      const b = worldPts[(i + 1) % nOut];
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const edgeLenSq = abx * abx + aby * aby;
      if (edgeLenSq < 144) continue; // Tiny curve chord (< 12mm) already well-represented by vertices
      const edgeMinX = a.x < b.x ? a.x : b.x;
      const edgeMaxX = a.x > b.x ? a.x : b.x;
      const edgeMinY = a.y < b.y ? a.y : b.y;
      const edgeMaxY = a.y > b.y ? a.y : b.y;
      if (
        edgeMaxX < holeBb.minX - maxProjDist ||
        edgeMinX > holeBb.maxX + maxProjDist ||
        edgeMaxY < holeBb.minY - maxProjDist ||
        edgeMinY > holeBb.maxY + maxProjDist
      ) {
        continue;
      }
      const edgeLen = Math.sqrt(edgeLenSq);
      const midX = (a.x + b.x) * 0.5;
      const midY = (a.y + b.y) * 0.5;
      const halfEdge = edgeLen * 0.5;
      const radiusSq = (halfEdge + maxProjDist) * (halfEdge + maxProjDist);
      for (let hv = 0; hv < hole.length; hv++) {
        const hPt = hole[hv];
        const dxMid = hPt.x - midX;
        const dyMid = hPt.y - midY;
        if (dxMid * dxMid + dyMid * dyMid >= radiusSq) continue;
        const proj = closestPointOnSegment(hPt, a, b);
        if (proj.t <= 0.06 || proj.t >= 0.94) continue;
        // Only add mid-edge entry if it beats the shortest vertex slit by a meaningful margin (> 4 mm)
        if (proj.d + 4.0 >= minVertSlit) continue;
        if (slitPenalizesGeometry(proj.pt, hPt, worldPts, holes, 0)) continue;
        const edgeDir = { x: abx / edgeLen, y: aby / edgeLen };
        const rawOut = { x: edgeDir.y, y: -edgeDir.x };
        const toCenterX = proj.pt.x - hPt.x;
        const toCenterY = proj.pt.y - hPt.y;
        const outDir =
          rawOut.x * toCenterX + rawOut.y * toCenterY >= 0
            ? rawOut
            : { x: -rawOut.x, y: -rawOut.y };
        candidates.push({
          entryIdx: i,
          pt: proj.pt,
          hv,
          wallDist: proj.d,
          blocked: false,
          isVertical:
            proj.pt.y > hPt.y + 0.1 &&
            Math.abs(proj.pt.x - hPt.x) <= Math.max(1.5, (proj.pt.y - hPt.y) * 0.15),
          isSharp: false,
          turnAngleDeg: 0,
          outDir,
          customOuterPt: proj.pt,
          edgeStartIdx: i,
        });
      }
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

  // Prioritize unblocked candidates near maxY, and lock onto sharp convex corners whenever available
  const unblocked = candidates.filter((c) => !c.blocked);
  const availPool = unblocked.length > 0 ? unblocked : candidates;
  const topPool = availPool.filter((c) => c.pt.y >= maxY - TOP_FINISH_TOLERANCE_MM);
  const gravityPool = topPool.length > 0 ? topPool : availPool;
  const sharpInPool = gravityPool.filter((c) => c.isSharp && !c.customOuterPt);
  const evalPool = sharpInPool.length > 0 ? sharpInPool : gravityPool;
  const hasAnySharp = availPool.some((c) => c.isSharp && !c.customOuterPt);

  let best = evalPool[0];
  let bestScore = Infinity;

  for (const c of evalPool) {
    const dPrev = dist(prevPt, c.pt);
    const dNext = nextPt ? dist(c.pt, nextPt) : 0;

    // Count the complete in-and-out slit together with travel to and from this entry.
    const slitLength = c.wallDist * 2;
    const smoothPenalty = hasAnySharp && (!c.isSharp || c.customOuterPt) ? 2000 : 0;

    // Gravity preference: reward entries at or above the hole (vertical slit from above) and highest part corner
    const verticalSlitPenalty = c.isVertical ? -6.0 : c.pt.y >= hole[c.hv].y ? 4.0 : 25.0;
    const topHoleMatchBonus = c.hv === highestHoleV ? -1.5 : 0;
    const heightPenalty = (maxY - c.pt.y) * 8.0;

    const toPrev = normalizeVec({ x: prevPt.x - c.pt.x, y: prevPt.y - c.pt.y });
    const alignPrev = toPrev.x * c.outDir.x + toPrev.y * c.outDir.y;
    const alignPenalty = (1 - alignPrev) * 16;

    const score =
      slitLength * 0.25 +
      dPrev +
      dNext * 0.15 +
      smoothPenalty +
      verticalSlitPenalty +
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

  let worldMaxY = -Infinity;
  for (let i = 0; i < worldPts.length; i++) {
    if (worldPts[i].y > worldMaxY) worldMaxY = worldPts[i].y;
  }

  // entryIdx is also the final breakout corner on the return pass, so constrain it to the top zone
  const topCandidates = candidates.filter((c) => worldPts[c.index].y >= worldMaxY - TOP_FINISH_TOLERANCE_MM);
  const entryPool = topCandidates.length > 0 ? topCandidates : candidates;

  if (respectPinned && part.pinnedEntryCornerIndex !== null && part.pinnedEntryCornerIndex < worldPts.length) {
    entryIdx = part.pinnedEntryCornerIndex;
    const meta = part.corners.find((c) => c.index === entryIdx);
    entryTurn = meta?.turnAngleDeg ?? 0;
    entryIsSharp = Boolean(meta);
    pinnedUsed = true;
  } else {
    let bestIn = Infinity;
    for (const c of entryPool) {
      const pt = worldPts[c.index];
      const outDir = transformDirection(c.outwardNormal, part.transform);
      const toPrev = normalizeVec({ x: prevPt.x - pt.x, y: prevPt.y - pt.y });
      const align = toPrev.x * outDir.x + toPrev.y * outDir.y;
      const heightPenalty = (worldMaxY - pt.y) * 8.0;
      const score = dist(prevPt, pt) + (1 - align) * 0.25 + (c.isSharp ? 0 : 2000) + heightPenalty;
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
      const heightPenalty = (worldMaxY - pt.y) * 2.5;
      const score = dist(pt, nextPt) + (1 - align) * 0.25 + (c.isSharp ? 0 : 2000) + heightPenalty;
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
  const ox = outerPt.x;
  const oy = outerPt.y;
  const hx = holePt.x;
  const hy = holePt.y;
  const segMinX = (ox < hx ? ox : hx) - 1e-3;
  const segMaxX = (ox > hx ? ox : hx) + 1e-3;
  const segMinY = (oy < hy ? oy : hy) - 1e-3;
  const segMaxY = (oy > hy ? oy : hy) + 1e-3;

  const outerFlat = getCachedPolyFlat(outerPoly);
  const outerLen = outerFlat.length;
  if (outerLen >= 4) {
    let ax = outerFlat[outerLen - 2];
    let ay = outerFlat[outerLen - 1];
    for (let i = 0; i < outerLen; i += 2) {
      const bx = outerFlat[i];
      const by = outerFlat[i + 1];
      if (
        !((ax < segMinX && bx < segMinX) ||
          (ax > segMaxX && bx > segMaxX) ||
          (ay < segMinY && by < segMinY) ||
          (ay > segMaxY && by > segMaxY))
      ) {
        if (segmentsIntersectCoords(ox, oy, hx, hy, ax, ay, bx, by, true)) {
          return true;
        }
      }
      ax = bx;
      ay = by;
    }
  }

  for (let h = 0; h < holes.length; h++) {
    if (h === currentHoleIndex) continue;
    const otherHole = holes[h];
    const hBb = getCachedPolyBb(otherHole);
    if (segMaxX < hBb.minX || segMinX > hBb.maxX || segMaxY < hBb.minY || segMinY > hBb.maxY) {
      continue;
    }
    const hFlat = getCachedPolyFlat(otherHole);
    if (segmentCrossesPolygonInteriorFlat(ox, oy, hx, hy, hFlat, hFlat.length, hBb)) {
      return true;
    }
  }

  // Also reject slits that cut across the interior of the target hole itself
  const curHole = holes[currentHoleIndex];
  const curHoleFlat = getCachedPolyFlat(curHole);
  const curHoleLen = curHoleFlat.length;
  if (curHoleLen >= 4) {
    let ax = curHoleFlat[curHoleLen - 2];
    let ay = curHoleFlat[curHoleLen - 1];
    for (let i = 0; i < curHoleLen; i += 2) {
      const bx = curHoleFlat[i];
      const by = curHoleFlat[i + 1];
      if (
        !((ax < segMinX && bx < segMinX) ||
          (ax > segMaxX && bx > segMaxX) ||
          (ay < segMinY && by < segMinY) ||
          (ay > segMaxY && by > segMaxY))
      ) {
        if (segmentsIntersectCoords(ox, oy, hx, hy, ax, ay, bx, by, true)) {
          return true;
        }
      }
      ax = bx;
      ay = by;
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

  const slitClearanceCoords = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
    dx: number,
    dy: number,
  ): number => {
    if (segmentsIntersectCoords(ax, ay, bx, by, cx, cy, dx, dy, true)) return 0;
    const minSq = Math.min(
      pointToSegmentDistSqCoords(ax, ay, cx, cy, dx, dy),
      pointToSegmentDistSqCoords(bx, by, cx, cy, dx, dy),
      pointToSegmentDistSqCoords(cx, cy, ax, ay, bx, by),
      pointToSegmentDistSqCoords(dx, dy, ax, ay, bx, by),
    );
    return Math.sqrt(minSq);
  };

  const hasClearanceFromOthersAndSlits = (
    topPt: Point2D,
    botPt: Point2D,
    hIdx: number,
    parentHoleIdx: number | null,
    existingSlits: Array<{ a: Point2D; b: Point2D }>,
    minGap: number,
  ): boolean => {
    const tx = topPt.x;
    const ty = topPt.y;
    const bx = botPt.x;
    const by = botPt.y;
    const sMinX = (tx < bx ? tx : bx) - minGap;
    const sMaxX = (tx > bx ? tx : bx) + minGap;
    const sMinY = (ty < by ? ty : by) - minGap;
    const sMaxY = (ty > by ? ty : by) + minGap;

    for (let h = 0; h < holes.length; h++) {
      if (h === hIdx || h === parentHoleIdx) continue;
      const other = holes[h];
      const oBb = getCachedPolyBb(other);
      if (sMaxX < oBb.minX || sMinX > oBb.maxX || sMaxY < oBb.minY || sMinY > oBb.maxY) {
        continue;
      }
      const oFlat = getCachedPolyFlat(other);
      const oLen = oFlat.length;
      if (oLen < 4) continue;
      let cx = oFlat[oLen - 2];
      let cy = oFlat[oLen - 1];
      for (let i = 0; i < oLen; i += 2) {
        const dx = oFlat[i];
        const dy = oFlat[i + 1];
        if (
          !((cx < sMinX && dx < sMinX) ||
            (cx > sMaxX && dx > sMaxX) ||
            (cy < sMinY && dy < sMinY) ||
            (cy > sMaxY && dy > sMaxY))
        ) {
          if (slitClearanceCoords(tx, ty, bx, by, cx, cy, dx, dy) < minGap) {
            return false;
          }
        }
        cx = dx;
        cy = dy;
      }
    }
    for (const s of existingSlits) {
      const cx = s.a.x;
      const cy = s.a.y;
      const dx = s.b.x;
      const dy = s.b.y;
      if (
        (cx < sMinX && dx < sMinX) ||
        (cx > sMaxX && dx > sMaxX) ||
        (cy < sMinY && dy < sMinY) ||
        (cy > sMaxY && dy > sMaxY)
      ) {
        continue;
      }
      if (slitClearanceCoords(tx, ty, bx, by, cx, cy, dx, dy) < minGap) {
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
    const hpx = holePt.x;
    const hpy = holePt.y;
    const absSlope = slopeX < 0 ? -slopeX : slopeX;

    for (let p = 0; p < targetPts.length - 1; p++) {
      const a = targetPts[p];
      const b = targetPts[p + 1];
      const edgeMaxY = a.y > b.y ? a.y : b.y;
      if (edgeMaxY <= hpy + 1e-3) continue;

      const edgeMinX = a.x < b.x ? a.x : b.x;
      const edgeMaxX = a.x > b.x ? a.x : b.x;
      if (absSlope < 1e-9) {
        if (edgeMaxX < hpx - 1.25 || edgeMinX > hpx + 1.25) continue;
      } else {
        const edgeMinY = a.y < b.y ? a.y : b.y;
        const dyMin = Math.max(0, edgeMinY - hpy);
        const dyMax = Math.max(0, edgeMaxY - hpy);
        const x1 = hpx + slopeX * dyMin;
        const x2 = hpx + slopeX * dyMax;
        const rayMinX = (x1 < x2 ? x1 : x2) - 1.25;
        const rayMaxX = (x1 > x2 ? x1 : x2) + 1.25;
        if (edgeMaxX < rayMinX || edgeMinX > rayMaxX) continue;
      }

      const ex = b.x - a.x;
      const ey = b.y - a.y;
      const denom = slopeX * ey - ex;
      if (Math.abs(denom) < 1e-9) {
        if (Math.abs(slopeX) < 1e-9 && Math.abs(a.x - hpx) < 1e-3 && a.y > hpy + 1e-3) {
          const len = a.y - hpy;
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
      const dx = a.x - hpx;
      const dy = a.y - hpy;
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
      const snapTol = Math.min(1.2, Math.max(0.08, (hitPt.y - hpy) * 0.1));
      if (
        (clampedT <= 1e-3 || dist(hitPt, a) < snapTol) &&
        !slitPenalizesGeometry(a, holePt, outerPoly, holes, hIdx) &&
        hasClearanceFromOthersAndSlits(a, holePt, hIdx, targetIsHole, existingSlits, minGap) &&
        Math.abs(a.x - hpx) <= Math.max(1.2, Math.max(0, a.y - hpy) * 0.12)
      ) {
        best = { arcPos: p, outerPt: { x: a.x, y: a.y }, len: dist(a, holePt), isVertex: true };
      } else if (
        (clampedT >= 1 - 1e-3 || dist(hitPt, b) < snapTol) &&
        !slitPenalizesGeometry(b, holePt, outerPoly, holes, hIdx) &&
        hasClearanceFromOthersAndSlits(b, holePt, hIdx, targetIsHole, existingSlits, minGap) &&
        Math.abs(b.x - hpx) <= Math.max(1.2, Math.max(0, b.y - hpy) * 0.12)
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
  const orderedHoleIndices = [...holeIndices].sort(
    (a, b) => getCachedPolyBb(holes[b]).maxY - getCachedPolyBb(holes[a]).maxY,
  );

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
    const holeFlat = getCachedPolyFlat(hole);
    const holeLen = holeFlat.length;
    const holeBb = getCachedPolyBb(hole);
    let bestScore = Infinity;
    let bestPos = 0;
    let bestHoleV = 0;
    let bestDist = Infinity;
    let bestCustomPt: Point2D | undefined;

    for (let p = 0; p <= maxPos; p++) {
      const oPt = arcPts[p];
      const ox = oPt.x;
      const oy = oPt.y;
      const sharpBonus = sharpSet.has(arcOriginalIndices[p]) ? -3.5 : 0;
      let minHv = 0;
      let minDSq = Infinity;
      for (let i = 0, hv = 0; i < holeLen; i += 2, hv++) {
        const dx = ox - holeFlat[i];
        const dy = oy - holeFlat[i + 1];
        const dSq = dx * dx + dy * dy;
        if (dSq < minDSq) {
          minDSq = dSq;
          minHv = hv;
        }
      }
      const minD = Math.sqrt(minDSq);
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
    const maxMidDist = Math.min(bestVertDist - 4.0, bestDist);
    if (maxMidDist > 0) {
      for (let p = 0; p < arcPts.length - 1; p++) {
        const a = arcPts[p];
        const b = arcPts[p + 1];
        const abx = b.x - a.x;
        const aby = b.y - a.y;
        if (abx * abx + aby * aby < 144) continue;
        const eMinX = a.x < b.x ? a.x : b.x;
        const eMaxX = a.x > b.x ? a.x : b.x;
        const eMinY = a.y < b.y ? a.y : b.y;
        const eMaxY = a.y > b.y ? a.y : b.y;
        if (
          eMaxX < holeBb.minX - maxMidDist ||
          eMinX > holeBb.maxX + maxMidDist ||
          eMaxY < holeBb.minY - maxMidDist ||
          eMinY > holeBb.maxY + maxMidDist
        ) {
          continue;
        }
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
  obstacleTree: FlatBoxRTree<ObstaclePoly>,
  settings: MachineSettings,
  existingLoopIndex?: BoundingBoxSpatialIndex<{ partId: string; pts: Point2D[]; bb: BoundingBox }>,
): Point2D[] | null {
  if (settings.cornerLoopMode === 'none') return null;

  const inDx = cornerPt.x - prevPt.x;
  const inDy = cornerPt.y - prevPt.y;
  const outDx = nextPt.x - cornerPt.x;
  const outDy = nextPt.y - cornerPt.y;
  const lenInSq = inDx * inDx + inDy * inDy;
  const lenOutSq = outDx * outDx + outDy * outDy;
  if (lenInSq < 0.64 || lenOutSq < 0.64) return null;

  const lenIn = Math.sqrt(lenInSq);
  const lenOut = Math.sqrt(lenOutSq);
  const uInX = inDx / lenIn;
  const uInY = inDy / lenIn;
  const uOutX = outDx / lenOut;
  const uOutY = outDy / lenOut;
  const dot = Math.max(-1, Math.min(1, uInX * uOutX + uInY * uOutY));
  const alphaRad = Math.acos(dot);
  const turnDeg = (alphaRad * 180) / Math.PI;

  const minTurn = settings.minCornerAngleDeg;
  if (turnDeg < minTurn || turnDeg > 176) return null;

  const isSharpAngle = turnDeg >= 89.5; // interior <= 90.5 deg (acute and right corners)
  if (settings.cornerLoopMode === 'sharp' && !isSharpAngle) return null;
  if (settings.cornerLoopMode === 'flat' && isSharpAngle) return null;

  const outerFlat = getCachedPolyFlat(outerPoly);
  // Convex outer corner check: bisector pointing into waste must be outside outerPoly
  const bisDx = uInX - uOutX;
  const bisDy = uInY - uOutY;
  const bisLen = Math.hypot(bisDx, bisDy);
  const bisOutX = bisLen > 1e-9 ? bisDx / bisLen : 0;
  const bisOutY = bisLen > 1e-9 ? bisDy / bisLen : 0;
  const probeDist = Math.min(0.25, lenIn * 0.25, lenOut * 0.25);
  if (
    isPointInPolygonFlat(
      cornerPt.x + bisOutX * probeDist,
      cornerPt.y + bisOutY * probeDist,
      outerFlat,
      outerFlat.length,
    )
  ) {
    return null;
  }

  const cross = uInX * uOutY - uInY * uOutX;
  const s = cross >= 0 ? 1 : -1;
  const nInX = s * uInY;
  const nInY = -s * uInX;
  const halfTan = Math.tan(alphaRad * 0.5);
  const baseSize = Math.max(0.5, Math.min(10, settings.cornerLoopSizeMm || 2.5));
  const minClear = Math.max(1.2, Math.min(2.0, settings.clearanceMm * 0.3));
  const minClearSq = minClear * minClear;

  const trySize = (targetSize: number): Point2D[] | null => {
    const r = Math.min(targetSize * 0.65, targetSize / (1 + halfTan));
    const d = r * halfTan;
    if (r < 0.25 || d < 0.1) return null;

    const ptA = { x: cornerPt.x + uInX * d, y: cornerPt.y + uInY * d };
    const ptB = { x: cornerPt.x - uOutX * d, y: cornerPt.y - uOutY * d };
    const center = { x: ptA.x + nInX * r, y: ptA.y + nInY * r };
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
      if (isPointInPolygonFlat(p.x, p.y, outerFlat, outerFlat.length)) return null;
      for (const h of holes) {
        const hFlat = getCachedPolyFlat(h);
        if (isPointInPolygonFlat(p.x, p.y, hFlat, hFlat.length)) return null;
      }
    }

    const loopBb = getBoundingBox(pts);
    const lMinX = loopBb.minX - 1e-3;
    const lMaxX = loopBb.maxX + 1e-3;
    const lMinY = loopBb.minY - 1e-3;
    const lMaxY = loopBb.maxY + 1e-3;

    if (outerFlat.length >= 4) {
      const cx = cornerPt.x;
      const cy = cornerPt.y;
      let eax = outerFlat[outerFlat.length - 2];
      let eay = outerFlat[outerFlat.length - 1];
      for (let e = 0; e < outerFlat.length; e += 2) {
        const ebx = outerFlat[e];
        const eby = outerFlat[e + 1];
        if (
          !((eax < lMinX && ebx < lMinX) ||
            (eax > lMaxX && ebx > lMaxX) ||
            (eay < lMinY && eby < lMinY) ||
            (eay > lMaxY && eby > lMaxY))
        ) {
          const touchesCorner =
            (eax - cx) * (eax - cx) + (eay - cy) * (eay - cy) < 1e-6 ||
            (ebx - cx) * (ebx - cx) + (eby - cy) * (eby - cy) < 1e-6;
          for (let j = 0; j < pts.length - 1; j++) {
            if (touchesCorner && (j === 0 || j === pts.length - 2)) continue;
            const a = pts[j];
            const b = pts[j + 1];
            if (segmentsIntersectCoords(a.x, a.y, b.x, b.y, eax, eay, ebx, eby, true)) {
              return null;
            }
          }
        }
        eax = ebx;
        eay = eby;
      }
    }

    for (const h of holes) {
      const hFlat = getCachedPolyFlat(h);
      if (hFlat.length < 4) continue;
      let eax = hFlat[hFlat.length - 2];
      let eay = hFlat[hFlat.length - 1];
      for (let e = 0; e < hFlat.length; e += 2) {
        const ebx = hFlat[e];
        const eby = hFlat[e + 1];
        if (
          !((eax < lMinX && ebx < lMinX) ||
            (eax > lMaxX && ebx > lMaxX) ||
            (eay < lMinY && eby < lMinY) ||
            (eay > lMaxY && eby > lMaxY))
        ) {
          for (let j = 0; j < pts.length - 1; j++) {
            const a = pts[j];
            const b = pts[j + 1];
            if (segmentsIntersectCoords(a.x, a.y, b.x, b.y, eax, eay, ebx, eby, true)) {
              return null;
            }
          }
        }
        eax = ebx;
        eay = eby;
      }
    }

    const obsBlocked = obstacleTree.someBoxHit(
      loopBb.minX - minClear,
      loopBb.minY - minClear,
      loopBb.maxX + minClear,
      loopBb.maxY + minClear,
      (obs) => {
        if (obs.id === partId) return false;
        const obsFlat = obs.flat ?? getCachedPolyFlat(obs.pts);
        const obsLen = obsFlat.length;
        for (let i = 1; i < pts.length - 1; i++) {
          const p = pts[i];
          if (isPointInPolygonFlat(p.x, p.y, obsFlat, obsLen)) return true;
        }
        if (obsLen >= 4) {
          const oMinX = loopBb.minX - minClear;
          const oMaxX = loopBb.maxX + minClear;
          const oMinY = loopBb.minY - minClear;
          const oMaxY = loopBb.maxY + minClear;
          let eax = obsFlat[obsLen - 2];
          let eay = obsFlat[obsLen - 1];
          for (let e = 0; e < obsLen; e += 2) {
            const ebx = obsFlat[e];
            const eby = obsFlat[e + 1];
            if (
              !((eax < oMinX && ebx < oMinX) ||
                (eax > oMaxX && ebx > oMaxX) ||
                (eay < oMinY && eby < oMinY) ||
                (eay > oMaxY && eby > oMaxY))
            ) {
              for (let i = 1; i < pts.length - 1; i++) {
                const p = pts[i];
                if (pointToSegmentDistSqCoords(p.x, p.y, eax, eay, ebx, eby) < minClearSq) {
                  return true;
                }
              }
            }
            eax = ebx;
            eay = eby;
          }
        }
        for (let j = 0; j < pts.length - 1; j++) {
          if (
            segmentCrossesPolygonInteriorFlat(
              pts[j].x,
              pts[j].y,
              pts[j + 1].x,
              pts[j + 1].y,
              obsFlat,
              obsLen,
              obs.bb,
            )
          ) {
            return true;
          }
        }
        return false;
      },
    );
    if (obsBlocked) return null;

    // Keep relief loops clear of already-emitted loops on neighboring parts
    if (existingLoopIndex && existingLoopIndex.size > 0) {
      const loopBlocked = existingLoopIndex.some(loopBb, MIN_CUT_PATH_CLEARANCE_MM, (other) => {
        if (other.partId === partId) return false;
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          for (let j = 0; j < other.pts.length - 1; j++) {
            const c = other.pts[j];
            const d = other.pts[j + 1];
            if (segmentsIntersect(a, b, c, d, true)) return true;
            const dMin = Math.min(
              pointToSegmentDist(a, c, d),
              pointToSegmentDist(b, c, d),
              pointToSegmentDist(c, a, b),
              pointToSegmentDist(d, a, b),
            );
            if (dMin < MIN_CUT_PATH_CLEARANCE_MM) return true;
          }
        }
        return false;
      });
      if (loopBlocked) return null;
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
  onHoleDirection?: (holeIndex: number, dir: CutDirection) => void,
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
    const hEntry = att.holePts[att.holeVertexIdx];
    const hCog = getBoundingBox(att.holePts);
    const { loop: holeLoop, direction } = chooseBestContourDirection(
      att.holePts,
      att.holeVertexIdx,
      { x: (hCog.minX + hCog.maxX) * 0.5, y: (hCog.minY + hCog.maxY) * 0.5 },
      anchorPt,
      anchorPt,
    );
    onHoleDirection?.(att.holeIndex, direction);
    pushSegment('slit', [anchorPt, hEntry], part);
    if (att.children && att.children.length > 0) {
      emitArcWithHoleSlits(holeLoop, att.children, part, pushSegment, (pts, p) =>
        pushSegment('perimeter', pts, p),
        onHoleDirection,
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
      remnantCutLengthMm: 0,
      partReports: [],
      sharpEntryCount: 0,
      detourCount: 0,
      unroutedTravelCount: 0,
      totalParts: 0,
      holeCount: 0,
      estimatedTimeSec: 0,
      avgMomentArmXMm: 0,
      maxMomentArmXMm: 0,
      upperHalfFinishCount: 0,
      remnantSide: settings.remnantSide === 'left' ? 'left' : 'right',
      remnantWidthMm: settings.bedWidth,
      remnantHeightMm: settings.bedHeight,
      usedStripWidthMm: 0,
      remnantMeetsMinWidth: true,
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
    let cutPts: Point2D[];
    let cutHoles: Point2D[][];
    let cutPart = p;

    if (kerfOffsetMm > 1e-4) {
      const outerOff = getCachedOffsetClosedContour(p.localPoints, kerfOffsetMm);
      cutPts = outerOff.points.map((pt) => transformPoint(pt, p.transform));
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
      cutHoles = (p.localHoles ?? []).map((lh) =>
        getCachedOffsetClosedContour(lh, -kerfOffsetMm).points.map((pt) =>
          transformPoint(pt, p.transform),
        ),
      );
    } else {
      cutPts = getWorldPoints(p);
      cutHoles = getWorldHoles(p);
    }

    holeCount += cutHoles.length;
    worldMap.set(p.id, cutPts);
    holesMap.set(p.id, cutHoles);
    cutPartMap.set(p.id, cutPart);
    centerMap.set(p.id, { x: p.transform.x, y: p.transform.y });
    cogMap.set(p.id, getPartCenterOfGravity(p));
    const flat = getCachedPolyFlat(cutPts);
    obstacles.push({ id: p.id, pts: cutPts, bb: getBoundingBoxFlat(flat), flat });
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

  let cachedObstacleTree: FlatBoxRTree<ObstaclePoly> | null = null;
  const getObstacleTree = () => {
    if (!cachedObstacleTree) cachedObstacleTree = getObstacleRTree(obstacles);
    return cachedObstacleTree;
  };

  const resolveLeadInApproach = (
    partId: string,
    entryPt: Point2D,
    outDir: Point2D,
  ): Point2D | null => {
    const rampMm = Math.max(0, settings.leadInRampMm || 0);
    if (rampMm <= 1e-4) return null;

    const minPad = 0.8;
    const tree = getObstacleTree();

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

      const qMinX = Math.min(cand.x, entryPt.x) - minPad;
      const qMinY = Math.min(cand.y, entryPt.y) - minPad;
      const qMaxX = Math.max(cand.x, entryPt.x) + minPad;
      const qMaxY = Math.max(cand.y, entryPt.y) + minPad;

      const minPadSq = minPad * minPad;
      const blocked = tree.someBoxHit(qMinX, qMinY, qMaxX, qMaxY, (obs) => {
        const obsFlat = obs.flat ?? getCachedPolyFlat(obs.pts);
        const obsLen = obsFlat.length;
        if (isPointInPolygonFlat(cand.x, cand.y, obsFlat, obsLen)) return true;
        if (
          segmentCrossesPolygonInteriorFlat(
            cand.x,
            cand.y,
            entryPt.x,
            entryPt.y,
            obsFlat,
            obsLen,
            obs.bb,
          )
        ) {
          return true;
        }
        if (obs.id !== partId && obsLen >= 4) {
          if (
            cand.x >= obs.bb.minX - minPad &&
            cand.x <= obs.bb.maxX + minPad &&
            cand.y >= obs.bb.minY - minPad &&
            cand.y <= obs.bb.maxY + minPad
          ) {
            const cMinX = cand.x - minPad;
            const cMaxX = cand.x + minPad;
            const cMinY = cand.y - minPad;
            const cMaxY = cand.y + minPad;
            let ax = obsFlat[obsLen - 2];
            let ay = obsFlat[obsLen - 1];
            for (let i = 0; i < obsLen; i += 2) {
              const bx = obsFlat[i];
              const by = obsFlat[i + 1];
              if (
                !((ax < cMinX && bx < cMinX) ||
                  (ax > cMaxX && bx > cMaxX) ||
                  (ay < cMinY && by < cMinY) ||
                  (ay > cMaxY && by > cMaxY))
              ) {
                if (pointToSegmentDistSqCoords(cand.x, cand.y, ax, ay, bx, by) < minPadSq) {
                  return true;
                }
              }
              ax = bx;
              ay = by;
            }
          }
        }
        return false;
      });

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

  const emittedLoopIndex = new BoundingBoxSpatialIndex<{ partId: string; pts: Point2D[]; bb: BoundingBox }>(48);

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
    const obstacleTree = getObstacleTree();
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
        obstacleTree,
        settings,
        emittedLoopIndex,
      );
      currentRun.push(currPt);
      if (loopPts) {
        emitFn('perimeter', currentRun, part);
        emitFn('loop', loopPts, part);
        const loopBb = getBoundingBox(loopPts);
        emittedLoopIndex.insert({ partId: part.id, pts: loopPts, bb: loopBb }, loopBb);
        currentRun = [currPt];
      }
    }
    currentRun.push(arcPts[arcPts.length - 1]);
    emitFn('perimeter', currentRun, part);
  };

  /** Emit a complete 1-point part balancing |Cx - Px| in the upper half with CW/CCW direction optimization */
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
    const cog = cogMap.get(part.id)!;

    const ch = chooseBestSingleCorner(cutPart, wPts, cursor, nextTarget, settings.respectPinnedCorners, cog);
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

    // Optimize both CW and CCW contour traversal starting and closing at the chosen vertex
    const { loop, direction: cutDirection, finishSegmentKind } = chooseBestContourDirection(
      wPts,
      ch.entryIdx,
      cog,
      cursor,
      nextTarget,
    );

    const holeCutDirections: CutDirection[] = wHoles.map(() => 'cw');
    if (allowDetours && wHoles.length > 0) {
      const allHoleIndices = wHoles.map((_, idx) => idx);
      const attachments = computeVerticalHoleAttachments(wPts, wHoles, allHoleIndices, loop);
      emitArcWithHoleSlits(
        loop,
        attachments,
        cutPart,
        pushSegment,
        emitOuterPerimeter,
        (hIdx, dir) => {
          if (hIdx >= 0 && hIdx < holeCutDirections.length) holeCutDirections[hIdx] = dir;
        },
      );
    } else {
      emitOuterPerimeter(loop, cutPart);
    }

    const bb = getBoundingBox(wPts);
    const midY = (bb.minY + bb.maxY) * 0.5;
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
      centerOfGravity: cog,
      turnAngleDeg: ch.turnAngleDeg,
      perimeterMm: polygonPerimeter(wPts) + holePerimeter,
      cutDirection,
      finishSegmentKind,
      holeCutDirections: wHoles.length > 0 ? holeCutDirections : undefined,
      momentArmXMm: Math.abs(cog.x - entryPt.x),
      upperHalfFinish: entryPt.y >= midY - 0.5,
    });
  };

  const useSplitPass = false;
  if (useSplitPass && ordered.length >= 1) {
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

          if (emitToOutput && withDetours && wHoles.length > 0) {
            const allHoles = wHoles.map((_, h) => h);
            const fwdAtt = computeVerticalHoleAttachments(wPts, wHoles, allHoles, fwdArc);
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
          const cog = cogMap.get(part.id)!;
          const bb = getBoundingBox(wPts);
          const exitPt = wPts[ch.exitIdx];
          partReports.push({
            partId: part.id,
            partName: part.name,
            order: i,
            entryCornerIndex: mapOrigCornerIdx(part.id, ch.entryIdx, part.localPoints.length - 1),
            exitCornerIndex: mapOrigCornerIdx(part.id, ch.exitIdx, part.localPoints.length - 1),
            entryStatus: ch.status,
            entryPoint: wPts[ch.entryIdx],
            exitPoint: exitPt,
            centerOfGravity: cog,
            turnAngleDeg: ch.turnAngleDeg,
            perimeterMm: polygonPerimeter(wPts) + holePerimeter,
            cutDirection: signedPolygonArea(wPts) >= 0 ? 'ccw' : 'cw',
            momentArmXMm: Math.abs(cog.x - exitPt.x),
            upperHalfFinish: exitPt.y >= (bb.minY + bb.maxY) * 0.5 - 0.5,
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

    // Ensure any dry-run split stem does not route wire beneath uncompleted stem parts
    // or produce non-vertical hole slits on split holed stem parts.
    const isValidSplitStem = (stemCount: number): boolean => {
      if (stemCount === 0) return true;
      const savedLen = segments.length;
      const savedRep = partReports.length;
      const savedDist = totalDist;
      const savedCur = cursor;
      const savedUnrouted = unroutedTravelCount;
      const savedBlocked = pathBlocked;
      runSplitPassWithK(stemCount, true, allowDetours);
      const emitted = segments.slice(savedLen);
      // Restore state
      segments.length = savedLen;
      partReports.length = savedRep;
      totalDist = savedDist;
      cursor = savedCur;
      unroutedTravelCount = savedUnrouted;
      pathBlocked = savedBlocked;

      const lastSegByPart = new Map<string, number>();
      emitted.forEach((seg, sIdx) => {
        if (seg.partId && (seg.kind === 'perimeter' || seg.kind === 'loop' || seg.kind === 'slit')) {
          lastSegByPart.set(seg.partId, sIdx);
        }
      });
      for (let sIdx = 0; sIdx < emitted.length; sIdx++) {
        const seg = emitted[sIdx];
        if (seg.blocked) return false;
        if (seg.points.length < 2) continue;
        if (seg.kind === 'slit') {
          const p0 = seg.points[0];
          const p1 = seg.points[seg.points.length - 1];
          const dy = Math.abs(p0.y - p1.y);
          const dx = Math.abs(p0.x - p1.x);
          if (dy <= 0.1 || dx > Math.max(1.5, dy * 0.15)) {
            return false;
          }
        }
        if (seg.kind !== 'lead_in' && seg.kind !== 'bridge' && seg.kind !== 'return' && seg.kind !== 'slit') {
          continue;
        }
        for (let k = 0; k + 1 < seg.points.length; k++) {
          const a = seg.points[k];
          const b = seg.points[k + 1];
          const segMinX = Math.min(a.x, b.x);
          const segMaxX = Math.max(a.x, b.x);
          const segMinY = Math.min(a.y, b.y);
          for (let stemIdx = 0; stemIdx < stemCount; stemIdx++) {
            const stemPart = ordered[stemIdx];
            if (seg.partId === stemPart.id) continue;
            const finishIdx = lastSegByPart.get(stemPart.id) ?? -1;
            if (finishIdx >= 0 && sIdx >= finishIdx) continue;
            const stemBb = obstacles[stemIdx].bb;
            if (segMaxX > stemBb.minX + 0.5 && segMinX < stemBb.maxX - 0.5 && segMinY < stemBb.minY - 0.5) {
              return false;
            }
          }
        }
      }
      return true;
    };

    let bestK = minPinnedStemCount;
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
    const rankedK = kCandidates
      .map((k) => ({ k, len: runSplitPassWithK(k, false, false) }))
      .sort((a, b) => a.len - b.len);
    for (const { k, len } of rankedK) {
      if (!Number.isFinite(len)) continue;
      if (!allowDetours || isValidSplitStem(k)) {
        bestK = k;
        break;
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

  const remnantMetrics = computeRemnantMetrics(ordered, settings);

  // Schedule the optional final vertical remnant separation cut strictly after all part cuts complete
  if (
    settings.includeRemnantCut &&
    !pathBlocked &&
    ordered.length > 0 &&
    remnantMetrics.remnantWidthMm > 0 &&
    remnantMetrics.cutLineX > 0.5 &&
    remnantMetrics.cutLineX < settings.bedWidth - 0.5
  ) {
    const cutX = remnantMetrics.cutLineX;
    const cutStart = { x: cutX, y: settings.bedHeight };
    const cutEnd = { x: cutX, y: 0 };
    if (pushTravelSegment('bridge', cutStart)) {
      pushSegment('remnant_cut', [cutStart, cutEnd]);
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
  let remnantCutLengthMm = 0;
  for (const s of segments) {
    if (s.kind === 'perimeter' || s.kind === 'slit' || s.kind === 'loop') cutLengthMm += s.lengthMm;
    else if (s.kind === 'remnant_cut') {
      cutLengthMm += s.lengthMm;
      remnantCutLengthMm += s.lengthMm;
    } else if (s.kind === 'bridge') bridgeLengthMm += s.lengthMm;
    else if (s.kind === 'lead_in') leadInLengthMm += s.lengthMm;
    else if (s.kind === 'return') returnLengthMm += s.lengthMm;
  }

  let momentSum = 0;
  let maxMomentArmXMm = 0;
  let upperHalfFinishCount = 0;
  for (const r of partReports) {
    momentSum += r.momentArmXMm;
    if (r.momentArmXMm > maxMomentArmXMm) maxMomentArmXMm = r.momentArmXMm;
    if (r.upperHalfFinish) upperHalfFinishCount++;
  }
  const avgMomentArmXMm = partReports.length > 0 ? momentSum / partReports.length : 0;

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
    remnantCutLengthMm,
    partReports,
    sharpEntryCount,
    detourCount,
    unroutedTravelCount,
    totalParts: ordered.length,
    holeCount,
    estimatedTimeSec: travelSec,
    avgMomentArmXMm,
    maxMomentArmXMm,
    upperHalfFinishCount,
    remnantSide: remnantMetrics.remnantSide,
    remnantWidthMm: remnantMetrics.remnantWidthMm,
    remnantHeightMm: remnantMetrics.remnantHeightMm,
    usedStripWidthMm: remnantMetrics.usedStripWidthMm,
    remnantMeetsMinWidth: remnantMetrics.meetsMinWidth,
  };
}
