import type { BoundingBox, Point2D } from '../types/cad';
import {
  dist,
  isPointInPolygonFlat,
  normalizeVec,
  packPointsFlat,
  pointToSegmentDistSq,
  pointToSegmentDistSqCoords,
  segmentCrossesPolygonInteriorFlat,
} from './geometry';
import { FlatBoxRTree } from './spatialIndex';

export interface ObstaclePoly {
  id: string;
  pts: Point2D[];
  bb: BoundingBox;
  flat?: Float64Array;
}

const obstacleFlatCache = new WeakMap<Point2D[], Float64Array>();
function getObstacleFlat(obs: ObstaclePoly): Float64Array {
  if (obs.flat) return obs.flat;
  let flat = obstacleFlatCache.get(obs.pts);
  if (!flat) {
    flat = packPointsFlat(obs.pts);
    obstacleFlatCache.set(obs.pts, flat);
  }
  obs.flat = flat;
  return flat;
}

const obstacleTreeCache = new WeakMap<ObstaclePoly[], FlatBoxRTree<ObstaclePoly>>();

export function getObstacleRTree(obstacles: ObstaclePoly[]): FlatBoxRTree<ObstaclePoly> {
  let tree = obstacleTreeCache.get(obstacles);
  if (!tree) {
    for (let i = 0; i < obstacles.length; i++) {
      getObstacleFlat(obstacles[i]);
    }
    tree = FlatBoxRTree.fromItems(obstacles, (obs) => obs.bb);
    obstacleTreeCache.set(obstacles, tree);
  }
  return tree;
}

function convexHullCCW(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points;
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point2D, a: Point2D, b: Point2D) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-6) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-6) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Compute outward offset waypoint candidates from a polygon's vertices so
 * routed bridges avoid finished part geometry with a small stand-off.
 */
function buildOffsetWaypoints(
  poly: Point2D[],
  padMm: number,
  bedWidth: number,
  bedHeight: number,
  maxNodes = 48,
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

  // Keep high angular resolution around large curves so chords clear the obstacle surface
  const sampleCount = Math.min(n, maxNodes);
  const out: Point2D[] = [];
  const indices = new Set<number>();
  for (let k = 0; k < sampleCount; k++) {
    indices.add(sampleCount === n ? k : Math.floor((k * n) / sampleCount));
  }
  // Never subsample past genuine convex corners so flat-topped/curved shapes always remain routable
  if (sampleCount < n) {
    for (let i = 0; i < n; i++) {
      const prev = poly[(i - 1 + n) % n];
      const curr = poly[i];
      const next = poly[(i + 1) % n];
      const e1 = normalizeVec({ x: curr.x - prev.x, y: curr.y - prev.y });
      const e2 = normalizeVec({ x: next.x - curr.x, y: next.y - curr.y });
      if ((e1.x * e2.y - e1.y * e2.x) * windingSign > 0.25) {
        indices.add(i);
      }
    }
  }

  for (const i of indices) {
    const prev = poly[(i - 1 + n) % n];
    const curr = poly[i];
    const next = poly[(i + 1) % n];

    const e1 = normalizeVec({ x: curr.x - prev.x, y: curr.y - prev.y });
    const e2 = normalizeVec({ x: next.x - curr.x, y: next.y - curr.y });

    // For CCW polygon, outward normal of edge (dx, dy) is (dy, -dx); invert for CW (mirrored) polygons
    const n1 = { x: e1.y * windingSign, y: -e1.x * windingSign };
    const n2 = { x: e2.y * windingSign, y: -e2.x * windingSign };
    const avg = normalizeVec({ x: n1.x + n2.x, y: n1.y + n2.y });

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

    // Keep detour waypoints inside the bed instead of clamping them onto its edges.
    if (wx >= 1 && wx <= bedWidth - 1 && wy >= 1 && wy <= bedHeight - 1) {
      out.push({ x: wx, y: wy });
    }
  }

  return out;
}

function buildEndpointEscapeWaypoints(
  anchor: Point2D,
  tree: FlatBoxRTree<ObstaclePoly>,
  padMm: number,
): Point2D[] {
  const candidates: Point2D[] = [];
  tree.forEachBoxHit(anchor.x - 1, anchor.y - 1, anchor.x + 1, anchor.y + 1, (obstacle) => {
    const n = obstacle.pts.length;
    if (n < 3) return;

    let signedArea2 = 0;
    for (let i = 0; i < n; i++) {
      const a = obstacle.pts[i];
      const b = obstacle.pts[(i + 1) % n];
      signedArea2 += a.x * b.y - b.x * a.y;
    }
    const windingSign = signedArea2 >= 0 ? 1 : -1;
    const outwardNormals: Point2D[] = [];

    for (let i = 0; i < n; i++) {
      const a = obstacle.pts[i];
      const b = obstacle.pts[(i + 1) % n];
      if ((a.x < anchor.x - 0.5 && b.x < anchor.x - 0.5) || (a.x > anchor.x + 0.5 && b.x > anchor.x + 0.5)) {
        continue;
      }
      if ((a.y < anchor.y - 0.5 && b.y < anchor.y - 0.5) || (a.y > anchor.y + 0.5 && b.y > anchor.y + 0.5)) {
        continue;
      }
      if (pointToSegmentDistSq(anchor, a, b) > 0.25) continue;

      const edge = normalizeVec({ x: b.x - a.x, y: b.y - a.y });
      outwardNormals.push({ x: edge.y * windingSign, y: -edge.x * windingSign });
    }
    if (outwardNormals.length === 0) return;

    const directions = [...outwardNormals];
    if (outwardNormals.length > 1) {
      directions.push(
        normalizeVec(
          outwardNormals.reduce(
            (sum, normal) => ({ x: sum.x + normal.x, y: sum.y + normal.y }),
            { x: 0, y: 0 },
          ),
        ),
      );
    }

    for (const direction of directions) {
      if (Math.hypot(direction.x, direction.y) < 1e-6) continue;
      const candidate = {
        x: anchor.x + direction.x * padMm,
        y: anchor.y + direction.y * padMm,
      };
      if (
        !isPointInsideAnyObstacle(candidate, tree, 0.1) &&
        !isSegmentBlocked(anchor, candidate, tree) &&
        !candidates.some((point) => dist(point, candidate) < 0.05)
      ) {
        candidates.push(candidate);
      }
    }
  });
  return candidates;
}

/** Check if a straight segment crosses any obstacle polygon interior */
function isSegmentBlocked(a: Point2D, b: Point2D, tree: FlatBoxRTree<ObstaclePoly>): boolean {
  const ax = a.x;
  const ay = a.y;
  const bx = b.x;
  const by = b.y;
  return tree.someSegmentHit(ax, ay, bx, by, 0.02, (obs) => {
    const flat = getObstacleFlat(obs);
    return segmentCrossesPolygonInteriorFlat(ax, ay, bx, by, flat, flat.length, obs.bb);
  });
}

/** Check if a point lies strictly inside any obstacle polygon */
function isPointInsideAnyObstacle(
  p: Point2D,
  tree: FlatBoxRTree<ObstaclePoly>,
  minMarginMm: number,
): boolean {
  const px = p.x;
  const py = p.y;
  const marginSq = minMarginMm * minMarginMm;
  return tree.someBoxHit(
    px - minMarginMm,
    py - minMarginMm,
    px + minMarginMm,
    py + minMarginMm,
    (obs) => {
      const flat = getObstacleFlat(obs);
      const len = flat.length;
      if (isPointInPolygonFlat(px, py, flat, len)) return true;
      if (minMarginMm > 0 && len >= 4) {
        const pMinX = px - minMarginMm;
        const pMaxX = px + minMarginMm;
        const pMinY = py - minMarginMm;
        const pMaxY = py + minMarginMm;
        let ax = flat[len - 2];
        let ay = flat[len - 1];
        for (let i = 0; i < len; i += 2) {
          const bx = flat[i];
          const by = flat[i + 1];
          if (!((ax < pMinX && bx < pMinX) || (ax > pMaxX && bx > pMaxX) || (ay < pMinY && by < pMinY) || (ay > pMaxY && by > pMaxY))) {
            if (pointToSegmentDistSqCoords(px, py, ax, ay, bx, by) < marginSq) {
              return true;
            }
          }
          ax = bx;
          ay = by;
        }
      }
      return false;
    },
  );
}

interface ObstacleWaypointCache {
  hullWaypoints: Map<ObstaclePoly, Point2D[]>;
  fullWaypoints: Map<ObstaclePoly, Point2D[]>;
}

const routerWaypointCache = new WeakMap<ObstaclePoly[], Map<string, ObstacleWaypointCache>>();

function deduplicateClosePoints(pts: Point2D[], minDistMm: number): Point2D[] {
  const out: Point2D[] = [];
  const minSq = minDistMm * minDistMm;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    let close = false;
    for (let j = 0; j < out.length; j++) {
      const dx = p.x - out[j].x;
      const dy = p.y - out[j].y;
      if (dx * dx + dy * dy < minSq) {
        close = true;
        break;
      }
    }
    if (!close) out.push(p);
  }
  return out;
}

function getWaypointCache(
  obstacles: ObstaclePoly[],
  tree: FlatBoxRTree<ObstaclePoly>,
  pad: number,
  bedWidth: number,
  bedHeight: number,
): ObstacleWaypointCache {
  let byPad = routerWaypointCache.get(obstacles);
  if (!byPad) {
    byPad = new Map();
    routerWaypointCache.set(obstacles, byPad);
  }
  const key = `${pad.toFixed(2)}:${bedWidth}:${bedHeight}`;
  let entry = byPad.get(key);
  if (!entry) {
    const hullWaypoints = new Map<ObstaclePoly, Point2D[]>();
    for (let i = 0; i < obstacles.length; i++) {
      const obs = obstacles[i];
      const hullPts = convexHullCCW(obs.pts);
      const raw = buildOffsetWaypoints(hullPts, pad, bedWidth, bedHeight, 18);
      const valid = raw.filter((wp) => !isPointInsideAnyObstacle(wp, tree, 0.15));
      hullWaypoints.set(obs, deduplicateClosePoints(valid, 2.5));
    }
    entry = {
      hullWaypoints,
      fullWaypoints: new Map(),
    };
    byPad.set(key, entry);
  }
  return entry;
}

function getFullObstacleWaypoints(
  cache: ObstacleWaypointCache,
  obs: ObstaclePoly,
  tree: FlatBoxRTree<ObstaclePoly>,
  pad: number,
  bedWidth: number,
  bedHeight: number,
): Point2D[] {
  let list = cache.fullWaypoints.get(obs);
  if (!list) {
    const raw = buildOffsetWaypoints(obs.pts, pad, bedWidth, bedHeight, 48);
    const valid = raw.filter((wp) => !isPointInsideAnyObstacle(wp, tree, 0.15));
    list = deduplicateClosePoints(valid, 2.5);
    cache.fullWaypoints.set(obs, list);
  }
  return list;
}

/** Run A* shortest-path across visibility graph nodes (node 0 = start, node 1 = end) */
function aStarVisibility(nodes: Point2D[], tree: FlatBoxRTree<ObstaclePoly>): Point2D[] | null {
  const n = nodes.length;
  if (n < 2) return null;

  const endPt = nodes[1];
  const gScore = new Float64Array(n);
  const heuristic = new Float64Array(n);
  const prev = new Int32Array(n);
  const closed = new Uint8Array(n);

  gScore.fill(Infinity);
  prev.fill(-1);
  gScore[0] = 0;

  for (let i = 0; i < n; i++) {
    heuristic[i] = Math.hypot(endPt.x - nodes[i].x, endPt.y - nodes[i].y);
  }

  // Simple binary min-heap on (f, nodeIndex)
  const heapNodes: number[] = [0];
  const heapF: number[] = [heuristic[0]];

  const pushHeap = (nodeIdx: number, fVal: number) => {
    let idx = heapNodes.length;
    heapNodes.push(nodeIdx);
    heapF.push(fVal);
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (heapF[parent] <= fVal) break;
      heapNodes[idx] = heapNodes[parent];
      heapF[idx] = heapF[parent];
      idx = parent;
    }
    heapNodes[idx] = nodeIdx;
    heapF[idx] = fVal;
  };

  const popHeap = (): { u: number; f: number } => {
    const u = heapNodes[0];
    const f = heapF[0];
    const lastNode = heapNodes.pop()!;
    const lastF = heapF.pop()!;
    const len = heapNodes.length;
    if (len > 0) {
      let idx = 0;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        if (left >= len) break;
        let smallest = left;
        if (right < len && heapF[right] < heapF[left]) smallest = right;
        if (lastF <= heapF[smallest]) break;
        heapNodes[idx] = heapNodes[smallest];
        heapF[idx] = heapF[smallest];
        idx = smallest;
      }
      heapNodes[idx] = lastNode;
      heapF[idx] = lastF;
    }
    return { u, f };
  };

  while (heapNodes.length > 0) {
    const { u, f } = popHeap();
    if (closed[u]) continue;
    if (u === 1 || f >= gScore[1] - 1e-4) break;
    closed[u] = 1;

    const uPt = nodes[u];
    const gU = gScore[u];

    for (let v = 0; v < n; v++) {
      if (closed[v] || u === v) continue;
      const vPt = nodes[v];
      const w = Math.hypot(vPt.x - uPt.x, vPt.y - uPt.y);
      const alt = gU + w;
      if (alt + 1e-4 >= gScore[v]) continue;
      if (alt + heuristic[v] + 1e-4 >= gScore[1]) continue;

      if (!isSegmentBlocked(uPt, vPt, tree)) {
        gScore[v] = alt;
        prev[v] = u;
        pushHeap(v, alt + heuristic[v]);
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
 * Compute a non-crossing hot-wire bridge path from `start` to `end`.
 * Returns a direct line when clear; otherwise routes around parts using the
 * shortest available obstacle-avoiding visibility-graph path.
 */
export function routeSafeBridge(
  start: Point2D,
  end: Point2D,
  obstacles: ObstaclePoly[],
  bedWidth: number,
  bedHeight: number,
  clearanceMm: number,
): { points: Point2D[] | null; detoured: boolean } {
  const tree = getObstacleRTree(obstacles);

  // Fast path: straight corner-to-corner bridge is completely clear!
  if (!isSegmentBlocked(start, end, tree)) {
    return { points: [start, end], detoured: false };
  }

  // Prefer the standard safe clearance stand-off, with tighter fallback only if needed.
  const safePad = Math.max(3, Math.min(10, clearanceMm * 0.45));

  const tryRoute = (pad: number, allFull: boolean, corridorOnly: boolean): Point2D[] | null => {
    const cache = getWaypointCache(obstacles, tree, pad, bedWidth, bedHeight);
    const nodes: Point2D[] = [
      start,
      end,
      ...buildEndpointEscapeWaypoints(start, tree, pad),
      ...buildEndpointEscapeWaypoints(end, tree, pad),
    ];
    const fixedNodeCount = nodes.length;

    const nearPad = pad + 12;
    const appendObstacleNodes = (obs: ObstaclePoly) => {
      const bb = obs.bb;
      const touchesStartOrEnd =
        allFull ||
        (start.x >= bb.minX - nearPad &&
          start.x <= bb.maxX + nearPad &&
          start.y >= bb.minY - nearPad &&
          start.y <= bb.maxY + nearPad) ||
        (end.x >= bb.minX - nearPad &&
          end.x <= bb.maxX + nearPad &&
          end.y >= bb.minY - nearPad &&
          end.y <= bb.maxY + nearPad);

      const obsNodes = touchesStartOrEnd
        ? getFullObstacleWaypoints(cache, obs, tree, pad, bedWidth, bedHeight)
        : (cache.hullWaypoints.get(obs) ?? []);
      for (let j = 0; j < obsNodes.length; j++) {
        nodes.push(obsNodes[j]);
      }
    };

    if (corridorOnly) {
      const corridorPad = 75;
      tree.forEachBoxHit(
        Math.min(start.x, end.x) - corridorPad,
        Math.min(start.y, end.y) - corridorPad,
        Math.max(start.x, end.x) + corridorPad,
        Math.max(start.y, end.y) + corridorPad,
        appendObstacleNodes,
      );
    } else {
      for (let i = 0; i < obstacles.length; i++) {
        appendObstacleNodes(obstacles[i]);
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
            !isPointInsideAnyObstacle(wp, tree, 0.1)
          ) {
            nodes.push(wp);
          }
        }
      }
    }

    // Deduplicate against endpoint escapes
    const dedupNodes: Point2D[] = nodes.slice(0, fixedNodeCount);
    for (let i = fixedNodeCount; i < nodes.length; i++) {
      const cand = nodes[i];
      let close = false;
      for (let j = 0; j < dedupNodes.length; j++) {
        const dx = cand.x - dedupNodes[j].x;
        const dy = cand.y - dedupNodes[j].y;
        if (dx * dx + dy * dy < 6.25) {
          close = true;
          break;
        }
      }
      if (!close) dedupNodes.push(cand);
    }

    return aStarVisibility(dedupNodes, tree);
  };

  for (const pad of [safePad, 1.5]) {
    const routed =
      tryRoute(pad, false, true) ??
      tryRoute(pad, false, false) ??
      (pad <= 1.5 ? tryRoute(pad, true, false) : null);
    if (routed && routed.length >= 2) {
      return { points: routed, detoured: true };
    }
  }

  return { points: null, detoured: false };
}
