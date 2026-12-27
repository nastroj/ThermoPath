import type {
  BoundingBox,
  MachineSettings,
  PartContour,
  PartTransform,
  Point2D,
} from '../types/cad';
import {
  getBoundingBox,
  getSharpCornerTopAngles,
  getWorldPoints,
  hasTopSharpCornerAtAngle,
  isPolygonInBed,
  normalizeAngleDeg,
  polygonsOverlapOrTooClose,
  signedPolygonArea,
} from './geometry';
import { BoundingBoxSpatialIndex } from './spatialIndex';

/** Fast evenly-spaced sub-polygon proxy for high-speed collision checks on smooth curves */
export function simplifyLoop(pts: Point2D[], maxVerts = 18): Point2D[] {
  if (pts.length <= maxVerts) return pts;
  const out: Point2D[] = [];
  const step = pts.length / maxVerts;
  for (let i = 0; i < maxVerts; i++) {
    out.push(pts[Math.floor(i * step)]);
  }
  return out;
}

type NestingOrderKey = 'bbox-area' | 'max-dim' | 'poly-area' | 'concavity' | 'height' | 'width';
type NestingAngleMode = 'narrow' | 'min-area' | 'diagonal' | 'rotated90' | 'inverted180' | 'alternating';
type NestingFillBias = 'top' | 'bottom';

interface NestingStrategy {
  order: NestingOrderKey;
  angleMode: NestingAngleMode;
  fillBias: NestingFillBias;
}

interface PartNestingMetrics {
  localBb: BoundingBox;
  absPolyArea: number;
  isCircular: boolean;
  isMirrorSymmetric: boolean;
  narrowAngleDeg: number;
  minAreaAngleDeg: number;
  sharpTopNormal: { ortho: number[]; exact: number[] };
  sharpTopFlipped: { ortho: number[]; exact: number[] };
}

interface PlacedItem {
  pts: Point2D[];
  fastPts: Point2D[];
  bb: BoundingBox;
}

interface PackingScore {
  unplacedCount: number;
  smoothTopCount: number;
  usedMaxX: number;
  usedMaxY: number;
  area: number;
  rotChanges: number;
}

function isBetterPackingScore(candidate: PackingScore, best: PackingScore): boolean {
  if (candidate.unplacedCount !== best.unplacedCount) {
    return candidate.unplacedCount < best.unplacedCount;
  }
  // Burn-mark prevention strictly beats material saving: fewer smooth-top entries always win.
  if (candidate.smoothTopCount !== best.smoothTopCount) {
    return candidate.smoothTopCount < best.smoothTopCount;
  }
  // Next objective: preserve the widest right-hand sheet remnant.
  if (candidate.usedMaxX < best.usedMaxX - 1.0) return true;
  if (candidate.usedMaxX > best.usedMaxX + 1.0) return false;
  // Secondary objective: tighter overall footprint area when strip width is essentially tied.
  if (candidate.area < best.area - 10) return true;
  if (candidate.area > best.area + 10) return false;
  if (Math.abs(candidate.usedMaxX - best.usedMaxX) > 0.1) {
    return candidate.usedMaxX < best.usedMaxX;
  }
  return candidate.rotChanges < best.rotChanges;
}

function computePartMetrics(part: PartContour): PartNestingMetrics {
  const localBb = getBoundingBox(part.localPoints);
  const absPolyArea = Math.abs(signedPolygonArea(part.localPoints));
  const isCircular =
    part.corners.length === 0 &&
    Math.abs(localBb.width - localBb.height) < Math.min(localBb.width, localBb.height) * 0.08;

  let narrowAngleDeg = 0;
  let bestWidth = Infinity;
  let minAreaAngleDeg = 0;
  let bestArea = Infinity;

  if (!isCircular) {
    const fastLocal = simplifyLoop(part.localPoints, 16);
    for (let a = 0; a < 180; a += 15) {
      const rad = (a * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of fastLocal) {
        const rx = p.x * cos - p.y * sin;
        const ry = p.x * sin + p.y * cos;
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
        if (ry < minY) minY = ry;
        if (ry > maxY) maxY = ry;
      }
      const width = maxX - minX;
      const area = width * (maxY - minY);
      if (width < bestWidth) {
        bestWidth = width;
        narrowAngleDeg = a;
      }
      if (area < bestArea) {
        bestArea = area;
        minAreaAngleDeg = a;
      }
    }
  }

  // Detect horizontal or vertical mirror symmetry on outer contour so redundant flips can be skipped
  let isMirrorSymmetric = isCircular;
  if (!isMirrorSymmetric && part.localPoints.length >= 3) {
    const samplePts = simplifyLoop(part.localPoints, 24);
    const twoCx = localBb.minX + localBb.maxX;
    const twoCy = localBb.minY + localBb.maxY;
    const tolSq = 1.5 * 1.5;
    let symX = true;
    let symY = true;
    for (const sp of samplePts) {
      if (symX) {
        const mx = twoCx - sp.x;
        let foundX = false;
        for (const op of part.localPoints) {
          const dx = op.x - mx;
          const dy = op.y - sp.y;
          if (dx * dx + dy * dy <= tolSq) {
            foundX = true;
            break;
          }
        }
        if (!foundX) symX = false;
      }
      if (symY) {
        const my = twoCy - sp.y;
        let foundY = false;
        for (const op of part.localPoints) {
          const dx = op.x - sp.x;
          const dy = op.y - my;
          if (dx * dx + dy * dy <= tolSq) {
            foundY = true;
            break;
          }
        }
        if (!foundY) symY = false;
      }
      if (!symX && !symY) break;
    }
    isMirrorSymmetric = symX || symY;
  }

  const sharpTopNormal = getSharpCornerTopAngles(part, false);
  const sharpTopFlipped = isMirrorSymmetric ? sharpTopNormal : getSharpCornerTopAngles(part, true);

  return {
    localBb,
    absPolyArea,
    isCircular,
    isMirrorSymmetric,
    narrowAngleDeg,
    minAreaAngleDeg,
    sharpTopNormal,
    sharpTopFlipped,
  };
}

function getNestingAngles(
  part: PartContour,
  metrics: PartNestingMetrics,
  settings: MachineSettings,
  angleMode: NestingAngleMode,
  partIdx: number,
  flipX = false,
): number[] {
  if (settings.rotationMode === 'locked') return [part.transform.rotationDeg];
  if (metrics.isCircular) return [0];

  const sharpTop = flipX ? metrics.sharpTopFlipped : metrics.sharpTopNormal;
  const prioritizeSharpTop = (base: number[]): number[] => {
    const hasSharp = sharpTop.ortho.length > 0 || sharpTop.exact.length > 0;
    if (!hasSharp) return base;
    const isSharpAngle = (deg: number) => hasTopSharpCornerAtAngle(part, deg, flipX);
    const preferred: number[] = [];
    const fallback: number[] = [];
    const addUnique = (list: number[], ang: number, minDiff = 1.5) => {
      const a = normalizeAngleDeg(ang);
      if (!list.some((x) => Math.min(Math.abs(x - a), 360 - Math.abs(x - a)) < minDiff)) {
        list.push(a);
      }
    };
    for (const a of base) {
      if (isSharpAngle(a)) addUnique(preferred, a);
      else addUnique(fallback, a);
    }
    // Guarantee every orthogonal sharp-top option is tried first.
    for (const a of sharpTop.ortho) addUnique(preferred, a);
    if (settings.rotationMode === 'free') {
      // Always include distinct non-orthogonal sharp-top angles when fewer than 2 ortho sharp angles exist
      // (e.g., lowercase a, e, or cams/ribs), or on the min-area / diagonal pass; otherwise keep up to 2 distinct exact angles.
      const maxExact =
        sharpTop.ortho.length < 2 || angleMode === 'min-area' || angleMode === 'diagonal' ? 4 : 0;
      let addedExact = 0;
      for (const a of sharpTop.exact) {
        if (addedExact >= maxExact) break;
        const normA = normalizeAngleDeg(a);
        if (
          !preferred.some((x) => Math.min(Math.abs(x - normA), 360 - Math.abs(x - normA)) < 8)
        ) {
          preferred.push(normA);
          addedExact++;
        }
      }
    } else if (settings.rotationMode === 'step15' && preferred.length === 0) {
      for (let a = 0; a < 360; a += 15) {
        if (isSharpAngle(a)) addUnique(preferred, a);
      }
    }
    return [...preferred, ...fallback];
  };

  if (settings.rotationMode === 'step90') {
    if (angleMode === 'rotated90') return prioritizeSharpTop([90, 270, 0, 180]);
    if (angleMode === 'inverted180') return prioritizeSharpTop([180, 0, 270, 90]);
    if (angleMode === 'alternating') {
      return prioritizeSharpTop(partIdx % 2 === 0 ? [0, 180, 90, 270] : [180, 0, 270, 90]);
    }
    return prioritizeSharpTop([0, 90, 180, 270]);
  }

  if (angleMode === 'rotated90') {
    return prioritizeSharpTop([90, 270, 0, 180]);
  }

  if (angleMode === 'inverted180') {
    return prioritizeSharpTop([
      180,
      0,
      270,
      90,
      (metrics.narrowAngleDeg + 180) % 360,
      metrics.narrowAngleDeg,
    ]);
  }

  if (angleMode === 'alternating') {
    return prioritizeSharpTop(partIdx % 2 === 0 ? [0, 180, 90, 270] : [180, 0, 270, 90]);
  }

  if (angleMode === 'min-area') {
    const a = metrics.minAreaAngleDeg;
    return prioritizeSharpTop([a, (a + 90) % 360, (a + 180) % 360, (a + 270) % 360, 0, 180]);
  }

  if (angleMode === 'diagonal') {
    const a = metrics.minAreaAngleDeg;
    return prioritizeSharpTop([45, 135, 225, 315, a, (a + 180) % 360]);
  }

  // Default ('narrow'): orthogonal set + narrowest horizontal width for tight vertical columns
  return prioritizeSharpTop([
    0,
    90,
    180,
    270,
    metrics.narrowAngleDeg,
    (metrics.narrowAngleDeg + 180) % 360,
  ]);
}

function sortUnlockedParts(
  unlocked: PartContour[],
  orderKey: NestingOrderKey,
  metricsById: Map<string, PartNestingMetrics>,
): PartContour[] {
  const sorted = [...unlocked];
  sorted.sort((a, b) => {
    const ma = metricsById.get(a.id)!;
    const mb = metricsById.get(b.id)!;
    const ba = ma.localBb;
    const bb = mb.localBb;
    let diff = 0;
    switch (orderKey) {
      case 'max-dim':
        diff = Math.max(bb.width, bb.height) - Math.max(ba.width, ba.height);
        if (Math.abs(diff) < 0.1) diff = bb.width * bb.height - ba.width * ba.height;
        break;
      case 'poly-area':
        diff = mb.absPolyArea - ma.absPolyArea;
        if (Math.abs(diff) < 1) diff = bb.width * bb.height - ba.width * ba.height;
        break;
      case 'concavity': {
        const cavA = Math.max(0, ba.width * ba.height - ma.absPolyArea);
        const cavB = Math.max(0, bb.width * bb.height - mb.absPolyArea);
        diff = cavB - cavA;
        if (Math.abs(diff) < 1) diff = bb.width * bb.height - ba.width * ba.height;
        break;
      }
      case 'height':
        diff = bb.height - ba.height;
        if (Math.abs(diff) < 0.1) diff = bb.width - ba.width;
        break;
      case 'width':
        diff = bb.width - ba.width;
        if (Math.abs(diff) < 0.1) diff = bb.height - ba.height;
        break;
      case 'bbox-area':
      default:
        diff = bb.width * bb.height - ba.width * ba.height;
        break;
    }
    return Math.abs(diff) > 1e-6 ? diff : a.id.localeCompare(b.id);
  });
  return sorted;
}

function buildNestingStrategies(
  unlockedCount: number,
  settings: MachineSettings,
  hasNonCircular: boolean,
): { strategies: NestingStrategy[]; maxPasses: number } {
  const canRotateFreely =
    hasNonCircular && (settings.rotationMode === 'free' || settings.rotationMode === 'step15');
  const canRotate90 = hasNonCircular && settings.rotationMode === 'step90';
  const maxPasses =
    settings.rotationMode === 'locked'
      ? 2
      : unlockedCount <= 8
        ? 5
        : unlockedCount <= 20
          ? 4
          : unlockedCount <= 50
            ? 3
            : 2;

  const strategies: NestingStrategy[] = [
    // Pass 1 is always the baseline (largest bounding-box area first, narrow angles, top-fill).
    { order: 'bbox-area', angleMode: 'narrow', fillBias: 'top' },
  ];

  if (canRotateFreely) {
    strategies.push(
      { order: 'concavity', angleMode: 'inverted180', fillBias: 'bottom' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'alternating', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'min-area', fillBias: 'bottom' },
      { order: 'poly-area', angleMode: 'inverted180', fillBias: 'bottom' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'width', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'bbox-area', angleMode: 'diagonal', fillBias: 'bottom' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'min-area', fillBias: 'top' },
      // Fallbacks that still produce distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'min-area', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else if (canRotate90) {
    strategies.push(
      { order: 'concavity', angleMode: 'inverted180', fillBias: 'bottom' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'alternating', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'inverted180', fillBias: 'bottom' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'rotated90', fillBias: 'bottom' },
      { order: 'width', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'rotated90', fillBias: 'top' },
      // Distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'rotated90', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else {
    strategies.push(
      { order: 'concavity', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'poly-area', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'narrow', fillBias: 'top' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  }

  return { strategies, maxPasses };
}

function runPackingPass(
  parts: PartContour[],
  lockedItems: PlacedItem[],
  orderedUnlocked: PartContour[],
  metricsById: Map<string, PartNestingMetrics>,
  settings: MachineSettings,
  angleMode: NestingAngleMode,
  fillBias: NestingFillBias,
  gap: number,
  margin: number,
): { parts: PartContour[]; score: PackingScore } {
  const cloned = parts.map((p) => ({
    ...p,
    transform: { ...p.transform },
    localPoints: p.localPoints,
    localHoles: p.localHoles,
    corners: p.corners,
  }));
  const clonedById = new Map(cloned.map((p) => [p.id, p]));
  const placed: PlacedItem[] = [...lockedItems];
  // Adaptive broad-phase grid cell size based on typical part dimension
  let dimSum = 0;
  let dimCount = 0;
  for (const item of placed) {
    dimSum += Math.max(item.bb.width, item.bb.height);
    dimCount++;
  }
  for (const u of orderedUnlocked) {
    const bb = metricsById.get(u.id)!.localBb;
    dimSum += Math.max(bb.width, bb.height);
    dimCount++;
  }
  const avgDim = dimCount > 0 ? dimSum / dimCount : 64;
  const adaptiveCellSize = Math.max(32, Math.min(180, Math.round(avgDim + gap)));
  const placedIndex = new BoundingBoxSpatialIndex<PlacedItem>(adaptiveCellSize);
  for (const item of placed) placedIndex.insert(item, item.bb);

  const isFreeExact = (candidatePts: Point2D[], candidateBb: BoundingBox) => {
    if (
      candidateBb.minX < margin - 0.6 ||
      candidateBb.minY < margin - 0.6 ||
      candidateBb.maxX > settings.bedWidth - margin + 0.6 ||
      candidateBb.maxY > settings.bedHeight - margin + 0.6
    ) {
      return false;
    }
    return !placedIndex.some(candidateBb, gap, (other) =>
      polygonsOverlapOrTooClose(candidatePts, candidateBb, other.pts, other.bb, gap),
    );
  };

  const isFreeTranslatedFast = (
    zeroFastPts: Point2D[],
    zeroBb: BoundingBox,
    cx: number,
    cy: number,
    fastGap = gap * 0.85,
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
    const blocked = placedIndex.some(bb, gap, (other) => {
      if (!movedPts) movedPts = zeroFastPts.map((pt) => ({ x: pt.x + cx, y: pt.y + cy }));
      return polygonsOverlapOrTooClose(movedPts, bb, other.fastPts, other.bb, fastGap);
    });
    return blocked ? null : bb;
  };

  let usedMaxX = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxX), margin);
  let usedMaxY = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxY), margin);
  let unplacedCount = 0;
  let parkX = settings.bedWidth + 20;
  let rotChanges = 0;

  // Compact horizontally by shifting precomputed world points in place (no trig recomputation).
  const compactTowardOrigin = (part: PartContour) => {
    const curPts = getWorldPoints(part);
    const curBb = getBoundingBox(curPts);
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const nextBb: BoundingBox = {
          minX: curBb.minX - step,
          maxX: curBb.maxX - step,
          minY: curBb.minY,
          maxY: curBb.maxY,
          width: curBb.width,
          height: curBb.height,
        };
        if (nextBb.minX < margin - 0.6) break;
        const shiftedPts = curPts.map((pt) => ({ x: pt.x - step, y: pt.y }));
        if (isFreeExact(shiftedPts, nextBb)) {
          part.transform.x -= step;
          for (let i = 0; i < curPts.length; i++) curPts[i].x -= step;
          curBb.minX = nextBb.minX;
          curBb.maxX = nextBb.maxX;
          moved = true;
        }
      }
    }
  };

  for (let uIdx = 0; uIdx < orderedUnlocked.length; uIdx++) {
    const sourcePart = orderedUnlocked[uIdx];
    const p = clonedById.get(sourcePart.id)!;
    const metrics = metricsById.get(p.id)!;
    const partFillBias: NestingFillBias =
      angleMode === 'alternating' && uIdx % 2 === 1
        ? fillBias === 'top'
          ? 'bottom'
          : 'top'
        : fillBias;
    if (settings.allowMirroring) {
      if (p.transform.flipY) {
        // Canonicalize vertical flip into flipX + 180 deg rotation so flipX === false always means unmirrored
        p.transform.flipY = false;
        p.transform.flipX = !p.transform.flipX;
        p.transform.rotationDeg = normalizeAngleDeg(p.transform.rotationDeg + 180);
      }
    } else {
      if (p.transform.flipX && p.transform.flipY) {
        p.transform.rotationDeg = normalizeAngleDeg(p.transform.rotationDeg + 180);
      }
      p.transform.flipX = false;
      p.transform.flipY = false;
    }
    const flipOptions =
      settings.allowMirroring && !metrics.isMirrorSymmetric
        ? [false, true]
        : [p.transform.flipX];

    let bestAngle = p.transform.rotationDeg;
    let bestFlipX = p.transform.flipX;
    let bestX = margin;
    let bestY = margin;
    let hasBestCandidate = false;
    let bestIsTopSharp = false;
    let bestRightmost = Infinity;
    let bestPrimaryY = partFillBias === 'top' ? -Infinity : Infinity;
    let bestTieBreak = Infinity;

    for (let flipIdx = 0; flipIdx < flipOptions.length; flipIdx++) {
      const flipX = flipOptions[flipIdx];
      const baseAngles = getNestingAngles(p, metrics, settings, angleMode, uIdx, flipX);
      const sharpTop = flipX ? metrics.sharpTopFlipped : metrics.sharpTopNormal;
      const evalAngle = (ang: number, angIdx: number) => {
        const isTopSharp =
          settings.rotationMode === 'locked' ||
          hasTopSharpCornerAtAngle(p, ang, flipX);
        // Once any sharp-corner-at-top orientation fits inside the sheet, skip smooth-top
        // orientations so rounded parts (like lowercase e, a, t, p) avoid burn marks on curves.
        if (hasBestCandidate && bestIsTopSharp && !isTopSharp) return;
        const zeroT: PartTransform = { ...p.transform, rotationDeg: ang, flipX, x: 0, y: 0 };
        const zeroPts = getWorldPoints(p, zeroT);
        const zeroFastPts = simplifyLoop(zeroPts, 28);
        const zeroBb = getBoundingBox(zeroPts);
        const minCenterX = margin - zeroBb.minX;
        const maxCenterX = settings.bedWidth - margin - zeroBb.maxX;
        const minCenterY = margin - zeroBb.minY;
        const maxCenterY = settings.bedHeight - margin - zeroBb.maxY;
        if (minCenterX > maxCenterX || minCenterY > maxCenterY) return;

        // Scan full sheet height on the left columns so parts stack vertically before moving right
        const searchMaxX = Math.min(
          maxCenterX,
          Math.max(minCenterX + 40, usedMaxX - zeroBb.minX + gap + 40),
        );
        const searchMaxY = maxCenterY;

        const stepX = Math.max(10, Math.min(20, zeroBb.width * 0.14));
        const ySpan = Math.max(1, maxCenterY - minCenterY);
        const stepY = Math.max(8, Math.min(18, ySpan / 11));

        const rawYs: number[] = [];
        for (let cy = minCenterY; cy <= searchMaxY; cy += stepY) rawYs.push(cy);
        if (rawYs[rawYs.length - 1] !== searchMaxY) rawYs.push(searchMaxY);

        const rawXs: number[] = [];
        for (let cx = minCenterX; cx <= searchMaxX; cx += stepX) rawXs.push(cx);
        if (rawXs[rawXs.length - 1] !== searchMaxX) rawXs.push(searchMaxX);

        const pushIfInRange = (values: number[], value: number, min: number, max: number) => {
          if (value >= min && value <= max) values.push(value);
        };
        for (let i = 0; i < placed.length; i++) {
          const obb = placed[i].bb;
          pushIfInRange(rawXs, obb.maxX + gap - zeroBb.minX, minCenterX, maxCenterX);
          pushIfInRange(rawXs, obb.minX - gap - zeroBb.maxX, minCenterX, maxCenterX);
          pushIfInRange(rawXs, obb.minX - zeroBb.minX, minCenterX, maxCenterX);
          pushIfInRange(rawXs, obb.maxX - zeroBb.maxX, minCenterX, maxCenterX);
          pushIfInRange(rawYs, obb.maxY + gap - zeroBb.minY, minCenterY, maxCenterY);
          pushIfInRange(rawYs, obb.minY - gap - zeroBb.maxY, minCenterY, maxCenterY);
          pushIfInRange(rawYs, obb.minY - zeroBb.minY, minCenterY, maxCenterY);
          pushIfInRange(rawYs, obb.maxY - zeroBb.maxY, minCenterY, maxCenterY);
        }

        const dedupSorted = (arr: number[]): number[] => {
          arr.sort((a, b) => a - b);
          const out: number[] = [];
          for (let i = 0; i < arr.length; i++) {
            const v = arr[i];
            if (out.length === 0 || v - out[out.length - 1] >= 0.01) {
              out.push(v);
            }
          }
          return out;
        };
        const candidateXs = dedupSorted(rawXs);
        const candidateYs = dedupSorted(rawYs);
        if (partFillBias === 'top') candidateYs.reverse();

        const bedPad = margin - 0.5;
        const flipMargin = settings.allowMirroring && !metrics.isMirrorSymmetric ? flipIdx * 0.25 : 0;
        const rotPrefMargin = settings.rotationMode === 'locked' ? 0 : angIdx * 0.05;
        const allShapesExactProxy =
          zeroPts.length === zeroFastPts.length &&
          placed.every((o) => o.pts.length === o.fastPts.length);

        const wouldAcceptCandidate = (cx: number, cy: number): boolean => {
          if (!hasBestCandidate) return true;
          if (isTopSharp && !bestIsTopSharp) return true;
          if (!isTopSharp && bestIsTopSharp) return false;
          const bbMaxX = zeroBb.maxX + cx;
          const bbMinX = zeroBb.minX + cx;
          const bbMinY = zeroBb.minY + cy;
          const bbMaxY = zeroBb.maxY + cy;
          const primaryY = partFillBias === 'top' ? bbMaxY : bbMinY;
          const tieBreak = bbMinY * 0.25 + bbMinX * 0.25 + flipMargin + rotPrefMargin;
          const narrower = bbMaxX < bestRightmost - 1.0;
          const sameWidth = Math.abs(bbMaxX - bestRightmost) <= 1.0;
          const betterY =
            partFillBias === 'top'
              ? primaryY > bestPrimaryY + 0.1
              : primaryY < bestPrimaryY - 0.1;
          const sameY = Math.abs(primaryY - bestPrimaryY) <= 0.1;
          return narrower || (sameWidth && (betterY || (sameY && tieBreak < bestTieBreak - 1e-6)));
        };

        const acceptCandidate = (cx: number, cy: number): boolean => {
          const bbMaxX = zeroBb.maxX + cx;
          const bbMinX = zeroBb.minX + cx;
          const bbMinY = zeroBb.minY + cy;
          const bbMaxY = zeroBb.maxY + cy;
          const primaryY = partFillBias === 'top' ? bbMaxY : bbMinY;
          const tieBreak = bbMinY * 0.25 + bbMinX * 0.25 + flipMargin + rotPrefMargin;
          hasBestCandidate = true;
          bestIsTopSharp = isTopSharp;
          bestRightmost = bbMaxX;
          bestPrimaryY = primaryY;
          bestTieBreak = tieBreak;
          bestAngle = ang;
          bestFlipX = flipX;
          bestX = cx;
          bestY = cy;
          return true;
        };

        const refineFastLeftX = (startCx: number, cy: number): number => {
          let curCx = startCx;
          for (const slide of [Math.max(4, stepX * 0.5), 4, 2, 1, 0.25]) {
            let guard = 0;
            while (guard < 8) {
              guard++;
              const nextCx = curCx - slide;
              if (nextCx < minCenterX - 1e-6) break;
              if (!isFreeTranslatedFast(zeroFastPts, zeroBb, nextCx, cy, gap)) break;
              curCx = nextCx;
            }
          }
          return curCx;
        };

        const verifyExactWithBackoff = (cx: number, cy: number): number | null => {
          if (allShapesExactProxy) return cx;
          for (let back = 0; back <= 6; back++) {
            const testCx = cx + back * 0.5;
            if (testCx > maxCenterX + 1e-6) break;
            const bb: BoundingBox = {
              minX: zeroBb.minX + testCx,
              maxX: zeroBb.maxX + testCx,
              minY: zeroBb.minY + cy,
              maxY: zeroBb.maxY + cy,
              width: zeroBb.width,
              height: zeroBb.height,
            };
            const exactPts = zeroPts.map((pt) => ({ x: pt.x + testCx, y: pt.y + cy }));
            if (isFreeExact(exactPts, bb)) return testCx;
          }
          return null;
        };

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
          if (!wouldAcceptCandidate(cx, cy)) return false;

          const fastBb = isFreeTranslatedFast(zeroFastPts, zeroBb, cx, cy, gap);
          if (!fastBb) return false;

          if (!allShapesExactProxy) {
            const exactPts = zeroPts.map((pt) => ({ x: pt.x + cx, y: pt.y + cy }));
            if (!isFreeExact(exactPts, fastBb)) return false;
          }

          return acceptCandidate(cx, cy);
        };

        let foundForAngle = false;
        if (placed.length === 0) {
          const optimalY = partFillBias === 'top' ? maxCenterY : minCenterY;
          if (wouldAcceptCandidate(minCenterX, optimalY)) {
            acceptCandidate(minCenterX, optimalY);
            foundForAngle = true;
          }
        } else {
          const minPossibleRight = zeroBb.maxX + minCenterX;
          for (const cy of candidateYs) {
            if (
              hasBestCandidate &&
              isTopSharp === bestIsTopSharp &&
              minPossibleRight >= bestRightmost - 1.0 &&
              !wouldAcceptCandidate(minCenterX, cy)
            ) {
              continue;
            }
            for (const cx of candidateXs) {
              if (hasBestCandidate && isTopSharp === bestIsTopSharp && zeroBb.maxX + cx > bestRightmost + stepX + 2.0) break;
              if (!isFreeTranslatedFast(zeroFastPts, zeroBb, cx, cy, gap)) continue;
              const tightCx = refineFastLeftX(cx, cy);
              if (!wouldAcceptCandidate(tightCx, cy)) {
                // candidateXs is ascending: first collision-free cx slid to contact is leftmost for this cy
                break;
              }
              const verifiedCx = verifyExactWithBackoff(tightCx, cy);
              if (
                verifiedCx !== null &&
                wouldAcceptCandidate(verifiedCx, cy) &&
                acceptCandidate(verifiedCx, cy)
              ) {
                foundForAngle = true;
              }
              break;
            }
          }
        }

        if (placed.length < 8 && (angIdx < 4 || !foundForAngle)) {
          const alignedPositions = new Map<string, Point2D>();
          const shifts: Point2D[] = [
            { x: gap, y: 0 },
            { x: -gap, y: 0 },
            { x: 0, y: gap },
            { x: 0, y: -gap },
          ];

          const pickFeatures = (pts: Point2D[], corners: { index: number }[] = []) => {
            const feats: Point2D[] = [];
            let iMinX = 0;
            let iMaxX = 0;
            let iMinY = 0;
            let iMaxY = 0;
            for (let i = 1; i < pts.length; i++) {
              if (pts[i].x < pts[iMinX].x) iMinX = i;
              if (pts[i].x > pts[iMaxX].x) iMaxX = i;
              if (pts[i].y < pts[iMinY].y) iMinY = i;
              if (pts[i].y > pts[iMaxY].y) iMaxY = i;
            }
            const idxs = new Set<number>([iMinX, iMaxX, iMinY, iMaxY]);
            for (let c = 0; c < Math.min(4, corners.length); c++) {
              if (corners[c].index < pts.length) idxs.add(corners[c].index);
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
                  if (!wouldAcceptCandidate(x, y)) continue;
                  const key = `${Math.round(x)},${Math.round(y)}`;
                  if (!alignedPositions.has(key)) {
                    alignedPositions.set(key, { x, y });
                  }
                }
              }
            }
          }

          if (alignedPositions.size > 0) {
            const sortedAlignedPositions = Array.from(alignedPositions.values())
              .sort((a, b) => {
                const aRightmost = Math.max(usedMaxX, zeroBb.maxX + a.x);
                const bRightmost = Math.max(usedMaxX, zeroBb.maxX + b.x);
                if (aRightmost !== bRightmost) return aRightmost - bRightmost;
                if (partFillBias === 'top') {
                  const aTopmost = Math.max(usedMaxY, zeroBb.maxY + a.y);
                  const bTopmost = Math.max(usedMaxY, zeroBb.maxY + b.y);
                  if (aTopmost !== bTopmost) return bTopmost - aTopmost;
                }
                return a.y - b.y || a.x - b.x;
              })
              .slice(0, 40);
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
      };

      for (let angIdx = 0; angIdx < baseAngles.length; angIdx++) {
        evalAngle(baseAngles[angIdx], angIdx);
      }
      // If free mode skipped sharpTop.exact above because ortho.length >= 2, still fall back to exact
      // sharp-top orientations whenever ortho angles failed to place the part on a sharp corner.
      if (
        settings.rotationMode === 'free' &&
        (!hasBestCandidate || !bestIsTopSharp) &&
        sharpTop.exact.length > 0
      ) {
        let extraIdx = baseAngles.length;
        for (const a of sharpTop.exact) {
          const normA = normalizeAngleDeg(a);
          if (!baseAngles.some((b) => Math.min(Math.abs(b - normA), 360 - Math.abs(b - normA)) < 2)) {
            evalAngle(normA, extraIdx++);
          }
        }
      }
    }

    if (hasBestCandidate) {
      if (Math.abs(bestAngle - p.transform.rotationDeg) > 0.5 || bestFlipX !== p.transform.flipX) {
        rotChanges++;
      }
      p.transform.rotationDeg = bestAngle;
      p.transform.flipX = bestFlipX;
      p.transform.x = bestX;
      p.transform.y = bestY;
      // Fine exact slide-to-contact compaction so parts sit snugly at exact clearanceMm
      compactTowardOrigin(p);
    } else {
      // Does not fit: park it right of the bed so it is visible and blocks export.
      unplacedCount++;
      const box = getBoundingBox(getWorldPoints(p));
      p.transform.x += parkX - box.minX;
      p.transform.y += margin - box.minY;
      parkX += box.width + gap;
      const unplacedItem = { pts: getWorldPoints(p), fastPts: getWorldPoints(p), bb: getBoundingBox(getWorldPoints(p)) };
      placed.push(unplacedItem);
      placedIndex.insert(unplacedItem, unplacedItem.bb);
      continue;
    }

    const finalPts = getWorldPoints(p);
    const finalBb = getBoundingBox(finalPts);
    const placedItem = { pts: finalPts, fastPts: simplifyLoop(finalPts, 28), bb: finalBb };
    placed.push(placedItem);
    placedIndex.insert(placedItem, finalBb);
    usedMaxX = Math.max(usedMaxX, finalBb.maxX);
    usedMaxY = Math.max(usedMaxY, finalBb.maxY);
  }

  const smoothTopCount = cloned.reduce((count, part) => {
    if (
      part.corners.some((c) => c.isSharp) &&
      !hasTopSharpCornerAtAngle(part, part.transform.rotationDeg, part.transform.flipX)
    ) {
      return count + 1;
    }
    return count;
  }, 0);

  return {
    parts: cloned,
    score: {
      unplacedCount,
      smoothTopCount,
      usedMaxX,
      usedMaxY,
      area: usedMaxX * usedMaxY,
      rotChanges,
    },
  };
}

export function packUnlockedCandidateLayouts(
  parts: PartContour[],
  settings: MachineSettings,
  maxCandidates = 4,
  maxPassesOverride?: number,
): PartContour[][] {
  const gap = Math.max(1, settings.clearanceMm + Math.max(0, settings.kerfWidthMm || 0));
  const margin = Math.max(4, Math.min(10, gap));

  const lockedItems: PlacedItem[] = [];
  const unlocked: PartContour[] = [];
  for (const p of parts) {
    if (p.locked) {
      const pts = getWorldPoints(p);
      lockedItems.push({ pts, fastPts: simplifyLoop(pts, 28), bb: getBoundingBox(pts) });
    } else {
      unlocked.push(p);
    }
  }

  if (unlocked.length === 0) {
    return [
      parts.map((p) => ({
        ...p,
        transform: { ...p.transform },
      })),
    ];
  }

  const metricsById = new Map<string, PartNestingMetrics>();
  let hasNonCircular = false;
  for (const p of unlocked) {
    const m = computePartMetrics(p);
    metricsById.set(p.id, m);
    if (!m.isCircular) hasNonCircular = true;
  }

  const { strategies, maxPasses: baseMaxPasses } = buildNestingStrategies(
    unlocked.length,
    settings,
    hasNonCircular,
  );
  const maxPasses = maxPassesOverride ? Math.min(baseMaxPasses, maxPassesOverride) : baseMaxPasses;
  const seenConfigs = new Set<string>();
  const orderCache = new Map<NestingOrderKey, { list: PartContour[]; sig: string }>();
  const results: Array<{ parts: PartContour[]; score: PackingScore; sig: string }> = [];
  let executedPasses = 0;

  for (const strategy of strategies) {
    if (executedPasses >= maxPasses) break;

    let cachedOrder = orderCache.get(strategy.order);
    if (!cachedOrder) {
      const list = sortUnlockedParts(unlocked, strategy.order, metricsById);
      const sig = list.map((p) => p.id).join('\0');
      cachedOrder = { list, sig };
      orderCache.set(strategy.order, cachedOrder);
    }

    const configKey = `${cachedOrder.sig}|${strategy.angleMode}|${strategy.fillBias}`;
    if (seenConfigs.has(configKey)) continue;
    seenConfigs.add(configKey);

    const candidate = runPackingPass(
      parts,
      lockedItems,
      cachedOrder.list,
      metricsById,
      settings,
      strategy.angleMode,
      strategy.fillBias,
      gap,
      margin,
    );
    executedPasses++;

    const layoutSig = candidate.parts
      .map(
        (p) =>
          `${p.id}:${Math.round(p.transform.x / 5)}:${Math.round(p.transform.y / 5)}:${Math.round(p.transform.rotationDeg)}:${p.transform.flipX ? 1 : 0}`,
      )
      .join('|');
    if (!results.some((r) => r.sig === layoutSig)) {
      results.push({ ...candidate, sig: layoutSig });
    }
  }

  results.sort((a, b) => (isBetterPackingScore(a.score, b.score) ? -1 : isBetterPackingScore(b.score, a.score) ? 1 : 0));

  if (results.length === 0) {
    return [
      parts.map((p) => ({
        ...p,
        transform: { ...p.transform },
      })),
    ];
  }

  const bestScore = results[0].score;
  const filtered = results.filter(
    (r) =>
      r.score.unplacedCount === bestScore.unplacedCount &&
      r.score.smoothTopCount === bestScore.smoothTopCount &&
      r.score.usedMaxX <= bestScore.usedMaxX + 45,
  );
  return (filtered.length > 0 ? filtered : results)
    .slice(0, Math.max(1, maxCandidates))
    .map((r) => r.parts);
}

/**
 * Width-first polygon nester that preserves a wide usable sheet remnant.
 * Tries several distinct part orders, rotation sets, and fill biases, keeping the best layout.
 * Uses simplified proxy polygons + translated bounding boxes for fast sweeps,
 * followed by exact horizontal compaction so final clearances are exact.
 */
export function packUnlockedParts(
  parts: PartContour[],
  settings: MachineSettings,
): PartContour[] {
  return packUnlockedCandidateLayouts(parts, settings, 1)[0];
}
