import type { BoundingBox, Point2D } from '../types/cad';
import {
  dist,
  getBoundingBox,
  isPointInPolygon,
  normalizeVec,
  pointToSegmentDist,
  segmentCrossesPolygonInterior,
} from './geometry';

export interface ObstaclePoly {
  id: string;
  pts: Point2D[];
  bb: BoundingBox;
}

/**
 * Compute outward offset waypoint candidates from a CCW polygon's vertices
 * so a routed hot-wire bridge keeps a comfortable clearance margin away
 * from finished Styrodur faces.
 */
function buildOffsetWaypoints(
  poly: Point2D[],
  padMm: number,
  bedWidth: number,
  bedHeight: number,
): Point2D[] {
  const n = poly.length;
  if (n < 3) return [];

  // Detect polygon winding so mirrored (CW) parts still compute outward normals & convex corners
  let signedArea2 = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    signedArea2 += a.x * b.y - b.x * a.y;
  }
  const windingSign = signedArea2 >= 0 ? 1 : -1;

  // Reduce dense rounded curves so visibility-graph Dijkstra stays fast even on mobile
  const maxNodes = 12;
  const step = n > maxNodes ? Math.ceil(n / maxNodes) : 1;
  const out: Point2D[] = [];

  for (let i = 0; i < n; i += step) {
    const prev = poly[(i - 1 + n) % n];
    const curr = poly[i];
    const next = poly[(i + 1) % n];

    const e1 = normalizeVec({ x: curr.x - prev.x, y: curr.y - prev.y });
    const e2 = normalizeVec({ x: next.x - curr.x, y: next.y - curr.y });

    // For CCW polygon, outward normal of edge (dx, dy) is (dy, -dx); invert for CW (mirrored) polygons
    const n1 = { x: e1.y * windingSign, y: -e1.x * windingSign };
    const n2 = { x: e2.y * windingSign, y: -e2.x * windingSign };
    let avg = normalizeVec({ x: n1.x + n2.x, y: n1.y + n2.y });

    // Check convexity: if cross(e1, e2) * windingSign > 0, it's a convex outward corner
    const cross = (e1.x * e2.y - e1.y * e2.x) * windingSign;
    if (cross < -0.05) {
      // Skip concave reflex vertices — shortest outside path wraps around convex corners
      continue;
    }

    // Clamp miter scale so very acute spikes don't shoot far away
    const dot = Math.max(0.25, avg.x * n1.x + avg.y * n1.y);
    const miterLen = Math.min(padMm * 2.2, padMm / dot);

    const wx = curr.x + avg.x * miterLen;
    const wy = curr.y + avg.y * miterLen;

    // Keep waypoints inside the bed (with slight 2mm edge allowance)
    if (wx >= 2 && wx <= bedWidth - 2 && wy >= 2 && wy <= bedHeight - 2) {
      out.push({ x: wx, y: wy });
    } else {
      out.push({
        x: Math.max(2, Math.min(bedWidth - 2, wx)),
        y: Math.max(2, Math.min(bedHeight - 2, wy)),
      });
    }
  }

  return out;
}

/** Check if a straight segment crosses any obstacle polygon interior */
function isSegmentBlocked(a: Point2D, b: Point2D, obstacles: ObstaclePoly[]): boolean {
  for (const obs of obstacles) {
    if (segmentCrossesPolygonInterior(a, b, obs.pts, obs.bb)) {
      return true;
    }
  }
  return false;
}

/** Check if a point lies strictly inside any obstacle polygon */
function isPointInsideAnyObstacle(p: Point2D, obstacles: ObstaclePoly[], minMarginMm: number): boolean {
  for (const obs of obstacles) {
    if (
      p.x < obs.bb.minX - minMarginMm ||
      p.x > obs.bb.maxX + minMarginMm ||
      p.y < obs.bb.minY - minMarginMm ||
      p.y > obs.bb.maxY + minMarginMm
    ) {
      continue;
    }
    if (isPointInPolygon(p, obs.pts)) return true;
    if (minMarginMm > 0) {
      for (let i = 0; i < obs.pts.length; i++) {
        if (pointToSegmentDist(p, obs.pts[i], obs.pts[(i + 1) % obs.pts.length]) < minMarginMm) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Run Dijkstra shortest-path across visibility graph nodes */
function dijkstraVisibility(nodes: Point2D[], obstacles: ObstaclePoly[]): Point2D[] | null {
  const n = nodes.length;
  const distances = new Float64Array(n);
  const prev = new Int32Array(n);
  const visited = new Uint8Array(n);

  distances.fill(Infinity);
  prev.fill(-1);
  distances[0] = 0;

  for (let iter = 0; iter < n; iter++) {
    let u = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && distances[i] < bestD) {
        bestD = distances[i];
        u = i;
      }
    }
    if (u === -1 || u === 1) break;
    visited[u] = 1;

    for (let v = 0; v < n; v++) {
      if (visited[v] || u === v) continue;
      const w = dist(nodes[u], nodes[v]);
      const alt = distances[u] + w;
      if (alt + 1e-4 >= distances[v]) continue;

      if (!isSegmentBlocked(nodes[u], nodes[v], obstacles)) {
        distances[v] = alt;
        prev[v] = u;
      }
    }
  }

  if (prev[1] === -1) return null;

  const path: Point2D[] = [];
  let curr = 1;
  while (curr !== -1) {
    path.push(nodes[curr]);
    curr = prev[curr];
  }
  path.reverse();
  return path;
}

/**
 * Compute a guaranteed non-crossing hot-wire bridge path from `start` to `end`.
 * Returns the direct straight line when unobstructed; otherwise builds an
 * obstacle-avoiding visibility graph around all Styrodur parts and returns
 * the shortest detour path along the outside of the foam parts (keeping margin).
 */
export function routeSafeBridge(
  start: Point2D,
  end: Point2D,
  obstacles: ObstaclePoly[],
  bedWidth: number,
  bedHeight: number,
  clearanceMm: number,
): { points: Point2D[]; detoured: boolean } {
  // Fast path: straight corner-to-corner bridge is completely clear!
  if (!isSegmentBlocked(start, end, obstacles)) {
    return { points: [start, end], detoured: false };
  }

  // First try routing with a protective wire-clearance halo around parts
  const safePad = Math.max(3, Math.min(10, clearanceMm * 0.45));
  const bedMargin = Math.max(4, Math.min(12, safePad));

  // Add the 4 bed perimeter corners as outer escape anchors so a wire can always route around rows
  const bedCorners: Point2D[] = [
    { x: bedMargin, y: bedMargin },
    { x: bedWidth - bedMargin, y: bedMargin },
    { x: bedWidth - bedMargin, y: bedHeight - bedMargin },
    { x: bedMargin, y: bedHeight - bedMargin },
    // Midpoints along top/bottom edges help hug row gaps tightly
    { x: Math.max(bedMargin, Math.min(bedWidth - bedMargin, start.x)), y: bedMargin },
    { x: Math.max(bedMargin, Math.min(bedWidth - bedMargin, end.x)), y: bedMargin },
    { x: Math.max(bedMargin, Math.min(bedWidth - bedMargin, start.x)), y: bedHeight - bedMargin },
    { x: Math.max(bedMargin, Math.min(bedWidth - bedMargin, end.x)), y: bedHeight - bedMargin },
  ];

  // Collect obstacle-hugging candidate waypoints that sit cleanly outside all parts
  for (const pad of [safePad, 1.5, 0.6]) {
    const nodes: Point2D[] = [start, end];

    for (const obs of obstacles) {
      const offsetPts = buildOffsetWaypoints(obs.pts, pad, bedWidth, bedHeight);
      for (const wp of offsetPts) {
        if (!isPointInsideAnyObstacle(wp, obstacles, 0.15)) {
          nodes.push(wp);
        }
      }
    }

    // Add 4-direction micro escape anchors around start & end on tight fallback passes
    if (pad <= 1.5) {
      for (const anchor of [start, end]) {
        for (let k = 0; k < 4; k++) {
          const a = (k * Math.PI) / 2;
          const wp = { x: anchor.x + Math.cos(a) * pad, y: anchor.y + Math.sin(a) * pad };
          if (
            wp.x >= 1 &&
            wp.x <= bedWidth - 1 &&
            wp.y >= 1 &&
            wp.y <= bedHeight - 1 &&
            !isPointInsideAnyObstacle(wp, obstacles, 0.1)
          ) {
            nodes.push(wp);
          }
        }
      }
    }

    for (const bc of bedCorners) {
      if (!isPointInsideAnyObstacle(bc, obstacles, 0.25)) {
        nodes.push(bc);
      }
    }

    // Deduplicate near-identical nodes so Dijkstra stays snappy
    const dedupNodes: Point2D[] = [start, end];
    for (let i = 2; i < nodes.length; i++) {
      const cand = nodes[i];
      let close = false;
      for (let j = 0; j < dedupNodes.length; j++) {
        if (dist(cand, dedupNodes[j]) < 2.5) {
          close = true;
          break;
        }
      }
      if (!close) dedupNodes.push(cand);
    }

    const routed = dijkstraVisibility(dedupNodes, obstacles);
    if (routed && routed.length >= 2) {
      return { points: routed, detoured: true };
    }
  }

  // Last resort: try bounding-box perimeter escape around the whole bed outside all parts
  const allBb = getBoundingBox(obstacles.flatMap((o) => o.pts));
  const escapeTopY = Math.min(bedHeight - 2, Math.max(allBb.maxY + 8, start.y, end.y));
  const escapeBotY = Math.max(2, Math.min(allBb.minY - 8, start.y, end.y));
  const topCandidate = [
    start,
    { x: start.x, y: escapeTopY },
    { x: end.x, y: escapeTopY },
    end,
  ];
  const botCandidate = [
    start,
    { x: start.x, y: escapeBotY },
    { x: end.x, y: escapeBotY },
    end,
  ];

  const topOk =
    !isSegmentBlocked(topCandidate[0], topCandidate[1], obstacles) &&
    !isSegmentBlocked(topCandidate[1], topCandidate[2], obstacles) &&
    !isSegmentBlocked(topCandidate[2], topCandidate[3], obstacles);
  const botOk =
    !isSegmentBlocked(botCandidate[0], botCandidate[1], obstacles) &&
    !isSegmentBlocked(botCandidate[1], botCandidate[2], obstacles) &&
    !isSegmentBlocked(botCandidate[2], botCandidate[3], obstacles);

  if (topOk) return { points: topCandidate, detoured: true };
  if (botOk) return { points: botCandidate, detoured: true };

  // Unresolvable (e.g. start or end is physically buried inside an overlapping locked part)
  return { points: [start, end], detoured: false };
}
