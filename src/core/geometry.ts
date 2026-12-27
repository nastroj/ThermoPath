import { inflatePathsD, JoinType, EndType } from 'clipper2-ts';
import type {
  BoundingBox,
  CornerInfo,
  PartContour,
  PartTransform,
  Point2D,
} from '../types/cad';

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;

export function dist(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function distSq(a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return dx * dx + dy * dy;
}

export function normalizeAngleDeg(angle: number): number {
  let a = angle % 360;
  if (a < 0) a += 360;
  return Math.abs(a) < 1e-6 ? 0 : a;
}

export function signedAngleDiffDeg(a: number, b: number): number {
  let d = (b - a + 180) % 360;
  if (d < 0) d += 360;
  return d - 180;
}

export function normalizeVec(v: Point2D): Point2D {
  const len = Math.hypot(v.x, v.y);
  if (len < 1e-9) return { x: 1, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

export function signedPolygonArea(pts: Point2D[]): number {
  const n = pts.length;
  if (n < 3) return 0;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    area += p.x * q.y - q.x * p.y;
  }
  return area * 0.5;
}

/** Exact 2D area centroid (center of mass for uniform sheet thickness) via Green's theorem */
export function getPolygonCentroid(pts: Point2D[]): Point2D {
  const n = pts.length;
  if (n === 0) return { x: 0, y: 0 };
  if (n < 3) {
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / n, y: sy / n };
  }

  let twiceArea = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    const cross = p.x * q.y - q.x * p.y;
    twiceArea += cross;
    cxAcc += (p.x + q.x) * cross;
    cyAcc += (p.y + q.y) * cross;
  }

  if (Math.abs(twiceArea) < 1e-6) {
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / n, y: sy / n };
  }

  const inv3A = 1 / (3 * twiceArea);
  return { x: cxAcc * inv3A, y: cyAcc * inv3A };
}

const localCogCache = new WeakMap<PartContour['localPoints'], Point2D>();

/** Center of Gravity of a part in world coordinates (subtracting any inner cutout holes) */
export function getPartCenterOfGravity(
  part: PartContour,
  overrideTransform?: PartTransform,
): Point2D {
  let localCog = localCogCache.get(part.localPoints);
  if (!localCog) {
    const outer = part.localPoints;
    const outerArea = Math.abs(signedPolygonArea(outer));
    const outerCenter = getPolygonCentroid(outer);

    if (!part.localHoles || part.localHoles.length === 0 || outerArea < 1e-6) {
      localCog = outerCenter;
    } else {
      let netArea = outerArea;
      let momentX = outerArea * outerCenter.x;
      let momentY = outerArea * outerCenter.y;

      for (const hole of part.localHoles) {
        const hArea = Math.abs(signedPolygonArea(hole));
        if (hArea < 1e-6) continue;
        const hCenter = getPolygonCentroid(hole);
        netArea -= hArea;
        momentX -= hArea * hCenter.x;
        momentY -= hArea * hCenter.y;
      }

      localCog =
        netArea <= 1e-6
          ? outerCenter
          : {
              x: momentX / netArea,
              y: momentY / netArea,
            };
    }
    localCogCache.set(part.localPoints, localCog);
  }

  return transformPoint(localCog, overrideTransform ?? part.transform);
}

export function polygonPerimeter(pts: Point2D[]): number {
  const n = pts.length;
  if (n < 2) return 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    total += dist(pts[i], pts[(i + 1) % n]);
  }
  return total;
}

export function polylineLength(pts: Point2D[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

export function getBoundingBox(pts: Point2D[]): BoundingBox {
  if (pts.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

/**
 * Offset a closed polygon contour perpendicular to its edges.
 * Positive `outwardOffsetMm` expands away from the polygon interior (outer part kerf +kerf/2),
 * and negative `outwardOffsetMm` shrinks into the interior (inner hole kerf -kerf/2),
 * regardless of whether the polygon is CCW or CW (e.g. mirrored parts or holes).
 */
export function offsetClosedContour(
  pts: Point2D[],
  outwardOffsetMm: number,
  miterLimitFactor = 2.2,
): { points: Point2D[]; vertexIndexMap: number[] } {
  const n = pts.length;
  const identityMap = pts.map((_, idx) => idx);
  if (n < 3 || Math.abs(outwardOffsetMm) < 1e-6) {
    return { points: pts.map((p) => ({ x: p.x, y: p.y })), vertexIndexMap: identityMap };
  }

  try {
    const path = pts.map((p) => ({ x: p.x, y: p.y }));
    const inflated = inflatePathsD(
      [path],
      outwardOffsetMm,
      JoinType.Miter,
      EndType.Polygon,
      miterLimitFactor,
      3,
    );
    if (!inflated || inflated.length === 0 || inflated[0].length < 3) {
      return { points: pts.map((p) => ({ x: p.x, y: p.y })), vertexIndexMap: identityMap };
    }

    // Pick the largest polygon by area in case an extreme negative offset splits a pinched contour
    let bestPath = inflated[0];
    let bestAbsArea = Math.abs(signedPolygonArea(bestPath));
    for (let i = 1; i < inflated.length; i++) {
      if (inflated[i].length < 3) continue;
      const a = Math.abs(signedPolygonArea(inflated[i]));
      if (a > bestAbsArea) {
        bestAbsArea = a;
        bestPath = inflated[i];
      }
    }

    const rawOut: Point2D[] = bestPath.map((p) => ({ x: p.x, y: p.y }));
    // Ensure orientation matches input orientation (CCW vs CW)
    const origArea = signedPolygonArea(pts);
    const newArea = signedPolygonArea(rawOut);
    const finalPts = origArea * newArea < 0 ? rawOut.slice().reverse() : rawOut;

    // Map each original vertex to the closest vertex on the offset contour
    const vertexIndexMap = pts.map((origPt) => {
      let bestIdx = 0;
      let bestD = Infinity;
      for (let j = 0; j < finalPts.length; j++) {
        const d = distSq(origPt, finalPts[j]);
        if (d < bestD) {
          bestD = d;
          bestIdx = j;
        }
      }
      return bestIdx;
    });

    return { points: finalPts, vertexIndexMap };
  } catch {
    return { points: pts.map((p) => ({ x: p.x, y: p.y })), vertexIndexMap: identityMap };
  }
}

const localOffsetContourCache = new WeakMap<
  Point2D[],
  Map<string, { points: Point2D[]; vertexIndexMap: number[] }>
>();

/** Memoized offsetClosedContour keyed by immutable local point-array reference and offset distance */
export function getCachedOffsetClosedContour(
  pts: Point2D[],
  outwardOffsetMm: number,
  miterLimitFactor = 2.2,
): { points: Point2D[]; vertexIndexMap: number[] } {
  if (pts.length < 3 || Math.abs(outwardOffsetMm) < 1e-6) {
    return { points: pts, vertexIndexMap: pts.map((_, idx) => idx) };
  }
  let byOffset = localOffsetContourCache.get(pts);
  if (!byOffset) {
    byOffset = new Map();
    localOffsetContourCache.set(pts, byOffset);
  }
  const key = `${Math.round(outwardOffsetMm * 10000)}:${Math.round(miterLimitFactor * 100)}`;
  let hit = byOffset.get(key);
  if (!hit) {
    hit = offsetClosedContour(pts, outwardOffsetMm, miterLimitFactor);
    byOffset.set(key, hit);
  }
  return hit;
}

/** Deduplicate near-coincident vertices and remove almost collinear mid-points along straight edges */
export function cleanPolygonPoints(raw: Point2D[], tolerance = 0.05): Point2D[] {
  const dedup: Point2D[] = [];
  for (const p of raw) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    if (dedup.length === 0 || dist(dedup[dedup.length - 1], p) > tolerance) {
      dedup.push({ x: p.x, y: p.y });
    }
  }
  if (dedup.length > 1 && dist(dedup[0], dedup[dedup.length - 1]) <= tolerance) {
    dedup.pop();
  }
  if (dedup.length < 3) return dedup;

  // Remove exact collinear intermediate vertices to keep corner indexing crisp
  const result: Point2D[] = [];
  const n = dedup.length;
  for (let i = 0; i < n; i++) {
    const prev = dedup[(i - 1 + n) % n];
    const curr = dedup[i];
    const next = dedup[(i + 1) % n];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < tolerance || l2 < tolerance) continue;
    const cross = Math.abs(v1x * v2y - v1y * v2x) / (l1 * l2);
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
    // Keep unless virtually straight (< ~0.3 deg)
    if (cross < 0.005 && dot > 0.999) continue;
    result.push(curr);
  }
  return result.length >= 3 ? result : dedup;
}

/** Normalize polygon to CCW orientation and center around its bounding-box midpoint */
export function normalizeLocalContour(raw: Point2D[]): {
  localPoints: Point2D[];
  center: Point2D;
} {
  const cleaned = cleanPolygonPoints(raw, 0.08);
  const bb = getBoundingBox(cleaned);
  const center: Point2D = {
    x: (bb.minX + bb.maxX) * 0.5,
    y: (bb.minY + bb.maxY) * 0.5,
  };
  let local = cleaned.map((p) => ({ x: p.x - center.x, y: p.y - center.y }));
  if (signedPolygonArea(local) < 0) {
    local = local.slice().reverse();
  }
  return { localPoints: local, center };
}

export function transformPoint(p: Point2D, t: PartTransform): Point2D {
  const fx = t.flipX ? -p.x : p.x;
  const fy = t.flipY ? -p.y : p.y;
  const rad = t.rotationDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: t.x + fx * cos - fy * sin,
    y: t.y + fx * sin + fy * cos,
  };
}

export function transformDirection(v: Point2D, t: PartTransform): Point2D {
  const fx = t.flipX ? -v.x : v.x;
  const fy = t.flipY ? -v.y : v.y;
  const rad = t.rotationDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return normalizeVec({
    x: fx * cos - fy * sin,
    y: fx * sin + fy * cos,
  });
}

function transformPoints(points: Point2D[], t: PartTransform): Point2D[] {
  const rad = t.rotationDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = t.flipX ? -1 : 1;
  const sy = t.flipY ? -1 : 1;
  return points.map((p) => {
    const x = p.x * sx;
    const y = p.y * sy;
    return { x: t.x + x * cos - y * sin, y: t.y + x * sin + y * cos };
  });
}

export function getWorldPoints(part: PartContour, overrideTransform?: PartTransform): Point2D[] {
  const t = overrideTransform ?? part.transform;
  return transformPoints(part.localPoints, t);
}

export function getOriginalWorldPoints(part: PartContour): Point2D[] {
  return transformPoints(part.localPoints, part.originalTransform);
}

export function getWorldHoles(part: PartContour, overrideTransform?: PartTransform): Point2D[][] {
  if (!part.localHoles || part.localHoles.length === 0) return [];
  const t = overrideTransform ?? part.transform;
  return part.localHoles.map((hole) => transformPoints(hole, t));
}

export function getOriginalWorldHoles(part: PartContour): Point2D[][] {
  if (!part.localHoles || part.localHoles.length === 0) return [];
  return part.localHoles.map((hole) => transformPoints(hole, part.originalTransform));
}

/**
 * Walk back/forward along a closed polygon to get a smoothed tangent direction
 * over at least `minChordMm` distance so micro-chamfers or tiny curve segments
 * don't produce noisy angle readings.
 */
function sampleChordVec(pts: Point2D[], startIdx: number, step: 1 | -1, minChordMm: number): Point2D {
  const n = pts.length;
  const origin = pts[startIdx];
  let acc = 0;
  let prev = origin;
  for (let k = 1; k < n; k++) {
    const idx = (startIdx + step * k + n * 4) % n;
    const curr = pts[idx];
    acc += dist(prev, curr);
    prev = curr;
    if (acc >= minChordMm || k === 1) {
      const dx = curr.x - origin.x;
      const dy = curr.y - origin.y;
      if (Math.hypot(dx, dy) >= minChordMm || k >= Math.min(4, n - 1)) {
        return normalizeVec({ x: dx, y: dy });
      }
    }
  }
  const fallback = pts[(startIdx + step + n) % n];
  return normalizeVec({ x: fallback.x - origin.x, y: fallback.y - origin.y });
}

/**
 * Detects sharp corners on a closed CCW polygon.
 * Prefers convex (outward-pointing) corners because a hot wire approaching from
 * outside can enter a convex apex cleanly without dwelling or clipping adjacent edges.
 */
export function detectCorners(localPoints: Point2D[], minCornerAngleDeg: number): CornerInfo[] {
  const n = localPoints.length;
  if (n < 3) return [];

  const bb = getBoundingBox(localPoints);
  const chordMm = Math.max(0.4, Math.min(2.5, Math.min(bb.width, bb.height) * 0.02));
  const corners: CornerInfo[] = [];

  for (let i = 0; i < n; i++) {
    const prev = localPoints[(i - 1 + n) % n];
    const curr = localPoints[i];
    const next = localPoints[(i + 1) % n];

    // Direct adjacent unit vectors for exact sharp corners
    const inRaw = normalizeVec({ x: curr.x - prev.x, y: curr.y - prev.y });
    const outRaw = normalizeVec({ x: next.x - curr.x, y: next.y - curr.y });

    const dotRaw = Math.max(-1, Math.min(1, inRaw.x * outRaw.x + inRaw.y * outRaw.y));
    const turnRawDeg = Math.acos(dotRaw) * RAD_TO_DEG;

    // Also inspect slightly smoothed vectors to reject noisy curve tessellation
    const backDir = sampleChordVec(localPoints, i, -1, chordMm);
    const fwdDir = sampleChordVec(localPoints, i, 1, chordMm);
    const inSmooth = { x: -backDir.x, y: -backDir.y };
    const outSmooth = fwdDir;
    const dotSmooth = Math.max(-1, Math.min(1, inSmooth.x * outSmooth.x + inSmooth.y * outSmooth.y));
    const turnSmoothDeg = Math.acos(dotSmooth) * RAD_TO_DEG;

    // A genuine corner stays sharp either locally at a long segment or over the chord window
    const segInLen = dist(prev, curr);
    const segOutLen = dist(curr, next);
    const isGenuineEdgePair = segInLen >= 1.5 && segOutLen >= 1.5;
    const effectiveTurnDeg = isGenuineEdgePair ? Math.max(turnRawDeg, turnSmoothDeg) : Math.min(turnRawDeg, turnSmoothDeg);

    // Outward normal for CCW vertex: average of right-hand normals of incoming and outgoing edges
    const nIn = { x: inSmooth.y, y: -inSmooth.x };
    const nOut = { x: outSmooth.y, y: -outSmooth.x };
    const bisector = normalizeVec({ x: nIn.x + nOut.x, y: nIn.y + nOut.y });

    // Convex corner check: cross(in, out) > 0 for CCW polygon
    const cross = inRaw.x * outRaw.y - inRaw.y * outRaw.x;
    const outwardNormal = cross >= 0
      ? normalizeVec({ x: backDir.x + fwdDir.x === 0 && backDir.y + fwdDir.y === 0 ? nIn.x : -(backDir.x + fwdDir.x), y: backDir.x + fwdDir.x === 0 && backDir.y + fwdDir.y === 0 ? nIn.y : -(backDir.y + fwdDir.y) })
      : bisector;

    const isSharp = effectiveTurnDeg >= minCornerAngleDeg;
    if (isSharp) {
      corners.push({
        index: i,
        turnAngleDeg: effectiveTurnDeg,
        interiorAngleDeg: Math.max(0, 180 - effectiveTurnDeg),
        isSharp: true,
        outwardNormal,
      });
    }
  }

  // Filter out adjacent micro-cluster duplicates on rounded-sharp corners (keep the sharpest within 2.5mm)
  if (corners.length > 1) {
    const sortedByAngle = [...corners].sort((a, b) => b.turnAngleDeg - a.turnAngleDeg);
    const kept: CornerInfo[] = [];
    for (const c of sortedByAngle) {
      const pt = localPoints[c.index];
      const tooClose = kept.some((k) => dist(localPoints[k.index], pt) < 2.2);
      if (!tooClose) kept.push(c);
    }
    return kept.sort((a, b) => a.index - b.index);
  }

  return corners;
}

/** Fallback candidate vertices when a smooth part (like a circle) has zero sharp corners */
export function getFallbackExtremeCornerIndices(pts: Point2D[]): number[] {
  if (pts.length === 0) return [];
  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].x < pts[minX].x) minX = i;
    if (pts[i].x > pts[maxX].x) maxX = i;
    if (pts[i].y < pts[minY].y) minY = i;
    if (pts[i].y > pts[maxY].y) maxY = i;
  }
  return Array.from(new Set([minX, maxX, minY, maxY]));
}

export function getCandidateCorners(part: PartContour): CornerInfo[] {
  if (part.corners.length > 0) return part.corners;
  const fallbackIds = getFallbackExtremeCornerIndices(part.localPoints);
  return fallbackIds.map((idx) => {
    const p = part.localPoints[idx];
    return {
      index: idx,
      turnAngleDeg: 0,
      interiorAngleDeg: 180,
      isSharp: false,
      outwardNormal: normalizeVec(p),
    };
  });
}

/**
 * Returns true if rotating `part` to `(rotationDeg, flipX)` places at least one
 * detected sharp corner within `toleranceMm` of the part's highest Y coordinate,
 * allowing gravity-safe top-edge-last wire entry/exit on a corner instead of a curve.
 */
export function hasTopSharpCornerAtAngle(
  part: PartContour,
  rotationDeg: number,
  flipX = false,
  toleranceMm = 1.5,
): boolean {
  if (part.corners.length === 0 || part.localPoints.length === 0) return false;
  const rad = rotationDeg * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = flipX ? -1 : 1;
  let maxY = -Infinity;
  for (let i = 0; i < part.localPoints.length; i++) {
    const p = part.localPoints[i];
    const ry = p.x * sx * sin + p.y * cos;
    if (ry > maxY) maxY = ry;
  }
  const threshold = maxY - toleranceMm;
  for (let i = 0; i < part.corners.length; i++) {
    const c = part.corners[i];
    if (!c.isSharp) continue;
    const p = part.localPoints[c.index];
    if (!p) continue;
    const ry = p.x * sx * sin + p.y * cos;
    if (ry >= threshold) return true;
  }
  return false;
}

/**
 * Computes rotation angles that place a sharp convex-hull corner at the exact top (maxY)
 * of `part` so the hot wire enters and exits on a corner instead of a smooth rounded edge.
 * Returns orthogonal angles (`0, 90, 180, 270`) that already qualify plus exact convex-hull
 * supporting-normal bisector angles for asymmetric/slanted shapes.
 */
export function getSharpCornerTopAngles(
  part: PartContour,
  flipX = false,
  toleranceMm = 1.5,
): { ortho: number[]; exact: number[] } {
  if (part.corners.length === 0 || part.localPoints.length < 3) {
    return { ortho: [], exact: [] };
  }
  const sharpSet = new Set<number>();
  for (const c of part.corners) {
    if (c.isSharp) sharpSet.add(c.index);
  }
  if (sharpSet.size === 0) return { ortho: [], exact: [] };

  const ortho: number[] = [];
  for (const deg of [0, 90, 180, 270]) {
    if (hasTopSharpCornerAtAngle(part, deg, flipX, toleranceMm)) {
      ortho.push(deg);
    }
  }

  // Transform vertices with flipX only to compute the exact convex hull
  const sx = flipX ? -1 : 1;
  const indexed = part.localPoints
    .map((p, i) => ({ x: p.x * sx, y: p.y, i }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (
    o: { x: number; y: number },
    a: { x: number; y: number },
    b: { x: number; y: number },
  ) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: typeof indexed = [];
  for (const p of indexed) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-6) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: typeof indexed = [];
  for (let k = indexed.length - 1; k >= 0; k--) {
    const p = indexed[k];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-6) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  const hLen = hull.length;
  const exact: number[] = [];

  for (let h = 0; h < hLen; h++) {
    const cur = hull[h];
    if (!sharpSet.has(cur.i)) continue;
    const prev = hull[(h - 1 + hLen) % hLen];
    const next = hull[(h + 1) % hLen];
    const e1x = cur.x - prev.x;
    const e1y = cur.y - prev.y;
    const e2x = next.x - cur.x;
    const e2y = next.y - cur.y;
    const l1 = Math.hypot(e1x, e1y);
    const l2 = Math.hypot(e2x, e2y);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const n1x = e1y / l1;
    const n1y = -e1x / l1;
    const n2x = e2y / l2;
    const n2y = -e2x / l2;
    const mx = n1x + n2x;
    const my = n1y + n2y;
    if (Math.hypot(mx, my) < 1e-6) continue;
    const deg = normalizeAngleDeg(90 - (Math.atan2(my, mx) * 180) / Math.PI);
    if (!exact.some((a) => Math.min(Math.abs(a - deg), 360 - Math.abs(a - deg)) < 3)) {
      exact.push(deg);
    }
  }

  return { ortho, exact };
}

export function isPointInPolygon(p: Point2D, poly: Point2D[]): boolean {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const pi = poly[i];
    const pj = poly[j];
    const intersects =
      pi.y > p.y !== pj.y > p.y &&
      p.x < ((pj.x - pi.x) * (p.y - pi.y)) / (pj.y - pi.y + 1e-12) + pi.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

export function bboxesOverlap(a: BoundingBox, b: BoundingBox, margin = 0): boolean {
  return (
    a.minX - margin <= b.maxX &&
    a.maxX + margin >= b.minX &&
    a.minY - margin <= b.maxY &&
    a.maxY + margin >= b.minY
  );
}

/** Proper segment-segment intersection (returns false if touching only at endpoints when strictInterior = true) */
export function segmentsIntersect(
  a: Point2D,
  b: Point2D,
  c: Point2D,
  d: Point2D,
  strictInterior = false,
): boolean {
  const rX = b.x - a.x;
  const rY = b.y - a.y;
  const sX = d.x - c.x;
  const sY = d.y - c.y;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-10) return false;

  const u = ((c.x - a.x) * rY - (c.y - a.y) * rX) / denom;
  const t = ((c.x - a.x) * sY - (c.y - a.y) * sX) / denom;

  if (strictInterior) {
    const eps = 1e-3;
    return t > eps && t < 1 - eps && u > eps && u < 1 - eps;
  }
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

export function pointToSegmentDistSq(p: Point2D, a: Point2D, b: Point2D): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq < 1e-12) return distSq(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq));
  const dx = p.x - (a.x + t * abx);
  const dy = p.y - (a.y + t * aby);
  return dx * dx + dy * dy;
}

export function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  return Math.sqrt(pointToSegmentDistSq(p, a, b));
}

export function polygonsOverlapOrTooClose(
  polyA: Point2D[],
  bbA: BoundingBox,
  polyB: Point2D[],
  bbB: BoundingBox,
  minClearanceMm = 0,
): boolean {
  if (!bboxesOverlap(bbA, bbB, minClearanceMm)) return false;

  const nA = polyA.length;
  const nB = polyB.length;

  // Edge intersections & containment can only happen when zero-margin bboxes overlap
  if (bboxesOverlap(bbA, bbB, 0)) {
    for (let i = 0; i < nA; i++) {
      const a1 = polyA[i];
      const a2 = polyA[(i + 1) % nA];
      const aMinX = a1.x < a2.x ? a1.x : a2.x;
      const aMaxX = a1.x > a2.x ? a1.x : a2.x;
      if (aMaxX < bbB.minX || aMinX > bbB.maxX) continue;
      const aMinY = a1.y < a2.y ? a1.y : a2.y;
      const aMaxY = a1.y > a2.y ? a1.y : a2.y;
      if (aMaxY < bbB.minY || aMinY > bbB.maxY) continue;

      for (let j = 0; j < nB; j++) {
        const b1 = polyB[j];
        const b2 = polyB[(j + 1) % nB];
        if ((b1.x < aMinX && b2.x < aMinX) || (b1.x > aMaxX && b2.x > aMaxX)) continue;
        if ((b1.y < aMinY && b2.y < aMinY) || (b1.y > aMaxY && b2.y > aMaxY)) continue;
        if (segmentsIntersect(a1, a2, b1, b2, false)) return true;
      }
    }

    if (isPointInPolygon(polyA[0], polyB) || isPointInPolygon(polyB[0], polyA)) {
      return true;
    }
  }

  // Clearance check via bbox-pruned vertex-to-edge squared distances
  if (minClearanceMm > 0.05) {
    const clearSq = minClearanceMm * minClearanceMm;
    const bExpMinX = bbB.minX - minClearanceMm;
    const bExpMaxX = bbB.maxX + minClearanceMm;
    const bExpMinY = bbB.minY - minClearanceMm;
    const bExpMaxY = bbB.maxY + minClearanceMm;
    for (let i = 0; i < nA; i++) {
      const p = polyA[i];
      if (p.x < bExpMinX || p.x > bExpMaxX || p.y < bExpMinY || p.y > bExpMaxY) continue;
      const pMinX = p.x - minClearanceMm;
      const pMaxX = p.x + minClearanceMm;
      const pMinY = p.y - minClearanceMm;
      const pMaxY = p.y + minClearanceMm;
      for (let j = 0; j < nB; j++) {
        const b1 = polyB[j];
        const b2 = polyB[(j + 1) % nB];
        if ((b1.x < pMinX && b2.x < pMinX) || (b1.x > pMaxX && b2.x > pMaxX)) continue;
        if ((b1.y < pMinY && b2.y < pMinY) || (b1.y > pMaxY && b2.y > pMaxY)) continue;
        if (pointToSegmentDistSq(p, b1, b2) < clearSq) {
          return true;
        }
      }
    }

    const aExpMinX = bbA.minX - minClearanceMm;
    const aExpMaxX = bbA.maxX + minClearanceMm;
    const aExpMinY = bbA.minY - minClearanceMm;
    const aExpMaxY = bbA.maxY + minClearanceMm;
    for (let j = 0; j < nB; j++) {
      const p = polyB[j];
      if (p.x < aExpMinX || p.x > aExpMaxX || p.y < aExpMinY || p.y > aExpMaxY) continue;
      const pMinX = p.x - minClearanceMm;
      const pMaxX = p.x + minClearanceMm;
      const pMinY = p.y - minClearanceMm;
      const pMaxY = p.y + minClearanceMm;
      for (let i = 0; i < nA; i++) {
        const a1 = polyA[i];
        const a2 = polyA[(i + 1) % nA];
        if ((a1.x < pMinX && a2.x < pMinX) || (a1.x > pMaxX && a2.x > pMaxX)) continue;
        if ((a1.y < pMinY && a2.y < pMinY) || (a1.y > pMaxY && a2.y > pMaxY)) continue;
        if (pointToSegmentDistSq(p, a1, a2) < clearSq) {
          return true;
        }
      }
    }
  }

  return false;
}

/** Check whether a straight bridge segment cuts through the interior of a polygon */
export function segmentCrossesPolygonInterior(
  a: Point2D,
  b: Point2D,
  poly: Point2D[],
  bb?: BoundingBox,
): boolean {
  const segMinX = a.x < b.x ? a.x : b.x;
  const segMaxX = a.x > b.x ? a.x : b.x;
  const segMinY = a.y < b.y ? a.y : b.y;
  const segMaxY = a.y > b.y ? a.y : b.y;
  if (
    bb &&
    (segMaxX + 0.01 < bb.minX ||
      segMinX - 0.01 > bb.maxX ||
      segMaxY + 0.01 < bb.minY ||
      segMinY - 0.01 > bb.maxY)
  ) {
    return false;
  }

  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % n];
    if ((p1.x < segMinX && p2.x < segMinX) || (p1.x > segMaxX && p2.x > segMaxX)) continue;
    if ((p1.y < segMinY && p2.y < segMinY) || (p1.y > segMaxY && p2.y > segMaxY)) continue;
    if (segmentsIntersect(a, b, p1, p2, true)) {
      return true;
    }
  }

  const isStrictlyInside = (pt: Point2D, edgePad: number): boolean => {
    if (!isPointInPolygon(pt, poly)) return false;
    const padSq = edgePad * edgePad;
    const pMinX = pt.x - edgePad;
    const pMaxX = pt.x + edgePad;
    const pMinY = pt.y - edgePad;
    const pMaxY = pt.y + edgePad;
    for (let i = 0; i < n; i++) {
      const p1 = poly[i];
      const p2 = poly[(i + 1) % n];
      if ((p1.x < pMinX && p2.x < pMinX) || (p1.x > pMaxX && p2.x > pMaxX)) continue;
      if ((p1.y < pMinY && p2.y < pMinY) || (p1.y > pMaxY && p2.y > pMaxY)) continue;
      if (pointToSegmentDistSq(pt, p1, p2) <= padSq) return false;
    }
    return true;
  };

  // Midpoint inside polygon
  const mid = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
  if (isStrictlyInside(mid, 0.25)) return true;

  // Also test quarter points in case bridge enters and exits via two existing vertices
  const q1 = { x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 };
  if (isStrictlyInside(q1, 0.4)) return true;
  const q2 = { x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 };
  if (isStrictlyInside(q2, 0.4)) return true;

  return false;
}

/**
 * Chain loose open line segments or polylines into closed polygon loops
 * when endpoints match within `tolerance`.
 */
export function chainOpenPathsIntoContours(
  paths: Point2D[][],
  tolerance = 0.75,
  onGap?: (gapMm: number) => void,
): Point2D[][] {
  const closed: Point2D[][] = [];
  const open: Point2D[][] = [];

  for (const path of paths) {
    if (path.length < 2) continue;
    if (path.length >= 3 && dist(path[0], path[path.length - 1]) <= tolerance) {
      closed.push(path.slice(0, -1));
    } else {
      open.push(path.map((p) => ({ x: p.x, y: p.y })));
    }
  }

  while (open.length > 0) {
    const chain = open.shift()!;
    let extended = true;
    while (extended) {
      extended = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];
      if (chain.length >= 3 && dist(head, tail) <= tolerance) {
        break;
      }
      let bestIdx = -1;
      let bestDist = tolerance;
      let mode: 'tail-start' | 'tail-end' | 'head-end' | 'head-start' = 'tail-start';

      for (let i = 0; i < open.length; i++) {
        const seg = open[i];
        const sStart = seg[0];
        const sEnd = seg[seg.length - 1];
        const d1 = dist(tail, sStart);
        if (d1 <= bestDist) {
          bestDist = d1;
          bestIdx = i;
          mode = 'tail-start';
        }
        const d2 = dist(tail, sEnd);
        if (d2 <= bestDist) {
          bestDist = d2;
          bestIdx = i;
          mode = 'tail-end';
        }
        const d3 = dist(head, sEnd);
        if (d3 <= bestDist) {
          bestDist = d3;
          bestIdx = i;
          mode = 'head-end';
        }
        const d4 = dist(head, sStart);
        if (d4 <= bestDist) {
          bestDist = d4;
          bestIdx = i;
          mode = 'head-start';
        }
      }

      if (bestIdx !== -1) {
        const seg = open.splice(bestIdx, 1)[0];
        if (mode === 'tail-start') {
          chain.push(...seg.slice(1));
        } else if (mode === 'tail-end') {
          chain.push(...seg.slice(0, -1).reverse());
        } else if (mode === 'head-end') {
          chain.unshift(...seg.slice(0, -1));
        } else {
          chain.unshift(...seg.slice(1).reverse());
        }
        extended = true;
      }
    }

    if (chain.length >= 3 && dist(chain[0], chain[chain.length - 1]) <= tolerance * 2.5) {
      closed.push(chain.slice(0, -1));
    } else if (chain.length >= 3) {
      // Auto-close near-closed shapes if still reasonable
      onGap?.(dist(chain[0], chain[chain.length - 1]));
      closed.push(chain);
    }
  }

  return closed;
}

/** Check if a contour fits wholly inside a rectangular bed */
export function isPolygonInBed(
  poly: Point2D[],
  bedWidth: number,
  bedHeight: number,
  margin = 0,
): boolean {
  const bb = getBoundingBox(poly);
  return (
    bb.minX >= margin - 0.1 &&
    bb.minY >= margin - 0.1 &&
    bb.maxX <= bedWidth - margin + 0.1 &&
    bb.maxY <= bedHeight - margin + 0.1
  );
}

/** Given an array of cumulative distances, interpolate exact position and segment index */
export function samplePointAtDistance(
  polyline: Point2D[],
  cumulativeDist: number[],
  targetDist: number,
): { point: Point2D; vertexIndex: number; t: number } {
  if (polyline.length === 0) {
    return { point: { x: 0, y: 0 }, vertexIndex: 0, t: 0 };
  }
  if (targetDist <= 0 || polyline.length === 1) {
    return { point: polyline[0], vertexIndex: 0, t: 0 };
  }
  const total = cumulativeDist[cumulativeDist.length - 1];
  if (targetDist >= total) {
    return {
      point: polyline[polyline.length - 1],
      vertexIndex: polyline.length - 2,
      t: 1,
    };
  }

  // Binary search for segment containing targetDist
  let lo = 0;
  let hi = cumulativeDist.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumulativeDist[mid] <= targetDist) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const d0 = cumulativeDist[lo];
  const d1 = cumulativeDist[lo + 1];
  const span = d1 - d0;
  const t = span > 1e-9 ? (targetDist - d0) / span : 0;
  const a = polyline[lo];
  const b = polyline[lo + 1];
  return {
    point: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t },
    vertexIndex: lo,
    t,
  };
}

/**
 * Groups an array of closed contours into outer parts with nested inner holes.
 * Contours strictly inside an odd number of enclosing parents become holes of
 * their immediate enclosing parent (handles letters like A, B, O, R and flanges).
 */
export function groupContoursIntoPartsWithHoles(
  contours: { pts: Point2D[]; name?: string }[],
): { outer: Point2D[]; holes: Point2D[][]; name?: string }[] {
  if (contours.length <= 1) {
    return contours.map((c) => ({ outer: c.pts, holes: [], name: c.name }));
  }

  const enriched = contours.map((c, idx) => ({
    idx,
    pts: c.pts,
    name: c.name,
    absArea: Math.abs(signedPolygonArea(c.pts)),
    bb: getBoundingBox(c.pts),
  }));

  // Find smallest strictly enclosing parent contour for each contour
  const parentOf = new Array<number>(enriched.length).fill(-1);
  for (let i = 0; i < enriched.length; i++) {
    const child = enriched[i];
    const samplePt = child.pts[0];
    let bestParent = -1;
    let bestArea = Infinity;

    for (let j = 0; j < enriched.length; j++) {
      if (i === j) continue;
      const cand = enriched[j];
      if (cand.absArea <= child.absArea * 1.02) continue;
      if (
        child.bb.minX < cand.bb.minX - 0.1 ||
        child.bb.maxX > cand.bb.maxX + 0.1 ||
        child.bb.minY < cand.bb.minY - 0.1 ||
        child.bb.maxY > cand.bb.maxY + 0.1
      ) {
        continue;
      }
      if (isPointInPolygon(samplePt, cand.pts) && cand.absArea < bestArea) {
        bestArea = cand.absArea;
        bestParent = j;
      }
    }
    parentOf[i] = bestParent;
  }

  // Compute nesting depth (even = solid outer part, odd = inner hole cutout)
  const depthOf = (idx: number): number => {
    let d = 0;
    let p = parentOf[idx];
    let guard = 0;
    while (p !== -1 && guard < 20) {
      d++;
      p = parentOf[p];
      guard++;
    }
    return d;
  };

  const resultMap = new Map<number, { outer: Point2D[]; holes: Point2D[][]; name?: string }>();
  for (let i = 0; i < enriched.length; i++) {
    if (depthOf(i) % 2 === 0) {
      resultMap.set(i, { outer: enriched[i].pts, holes: [], name: enriched[i].name });
    }
  }
  for (let i = 0; i < enriched.length; i++) {
    if (depthOf(i) % 2 === 1) {
      const parent = resultMap.get(parentOf[i]);
      if (parent) {
        parent.holes.push(enriched[i].pts);
      } else {
        resultMap.set(i, { outer: enriched[i].pts, holes: [], name: enriched[i].name });
      }
    }
  }

  return Array.from(resultMap.values());
}

/** Quick helper to build a fresh PartContour from raw mm vertices (with optional inner holes) */
export function createPartContour(params: {
  id: string;
  name: string;
  source: PartContour['source'];
  rawPoints: Point2D[];
  rawHoles?: Point2D[][];
  order: number;
  minCornerAngleDeg: number;
  overrideTransform?: Partial<PartTransform>;
}): PartContour {
  const { localPoints, center } = normalizeLocalContour(params.rawPoints);
  const localHoles =
    params.rawHoles && params.rawHoles.length > 0
      ? params.rawHoles
          .map((rawHole) => {
            const cleaned = cleanPolygonPoints(rawHole, 0.08);
            if (cleaned.length < 3) return null;
            let shifted = cleaned.map((p) => ({ x: p.x - center.x, y: p.y - center.y }));
            // Holes oriented CW (negative area) to oppose CCW outer contour
            if (signedPolygonArea(shifted) > 0) {
              shifted = shifted.slice().reverse();
            }
            return shifted;
          })
          .filter((h): h is Point2D[] => h !== null)
      : undefined;

  const transform: PartTransform = {
    x: params.overrideTransform?.x ?? center.x,
    y: params.overrideTransform?.y ?? center.y,
    rotationDeg: params.overrideTransform?.rotationDeg ?? 0,
    flipX: params.overrideTransform?.flipX ?? false,
    flipY: params.overrideTransform?.flipY ?? false,
  };
  return {
    id: params.id,
    name: params.name,
    source: params.source,
    localPoints,
    localHoles: localHoles && localHoles.length > 0 ? localHoles : undefined,
    originalTransform: { ...transform },
    transform: { ...transform },
    order: params.order,
    locked: false,
    pinnedEntryCornerIndex: null,
    pinnedExitCornerIndex: null,
    corners: detectCorners(localPoints, params.minCornerAngleDeg),
  };
}
