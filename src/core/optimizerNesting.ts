import {
  isTopStartEdge,
  type BoundingBox,
  type MachineSettings,
  type PartContour,
  type PartTransform,
  type Point2D,
} from '../types/cad';
import {
  getBoundingBoxFlat,
  getLocalPointsFlat,
  getSharpCornerTopAngles,
  hasTopSharpCornerAtAngle,
  normalizeAngleDeg,
  polygonsOverlapOrTooCloseFlat,
  signedPolygonArea,
  simplifyFlatLoop,
  transformPointsFlat,
} from './geometry';
import { BoundingBoxSpatialIndex } from './spatialIndex';

function mirrorTransformX(t: PartTransform, bedWidth: number): PartTransform {
  return {
    ...t,
    x: bedWidth - t.x,
    rotationDeg: normalizeAngleDeg(-t.rotationDeg),
    flipX: !t.flipX,
  };
}

function mirrorPartsHorizontal(parts: PartContour[], bedWidth: number): PartContour[] {
  return parts.map((p) => ({
    ...p,
    transform: mirrorTransformX(p.transform, bedWidth),
  }));
}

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
  flatPts: Float64Array;
  flatFastPts: Float64Array;
  bb: BoundingBox;
}

export interface PackingScore {
  unplacedCount: number;
  smoothTopCount: number;
  usedMaxX: number;
  usedMaxY: number;
  area: number;
  rotChanges: number;
}

export interface PackingStrategyTaskResult {
  strategyIndex: number;
  parts: PartContour[];
  score: PackingScore;
  sig: string;
}

function isBetterPackingScore(
  candidate: PackingScore,
  best: PackingScore,
  preferTopStart = false,
): boolean {
  if (candidate.unplacedCount !== best.unplacedCount) {
    return candidate.unplacedCount < best.unplacedCount;
  }
  // Burn-mark prevention strictly beats material saving: fewer smooth-top entries always win.
  if (candidate.smoothTopCount !== best.smoothTopCount) {
    return candidate.smoothTopCount < best.smoothTopCount;
  }
  // Prefer layouts that hug the starting edge vertically (top edge for top starts, bottom edge for bottom starts) when strip width is close.
  if (Math.abs(candidate.usedMaxX - best.usedMaxX) <= 16.0) {
    if (preferTopStart) {
      if (candidate.usedMaxY > best.usedMaxY + 2.0) return true;
      if (candidate.usedMaxY < best.usedMaxY - 2.0) return false;
    } else {
      if (candidate.usedMaxY < best.usedMaxY - 2.0) return true;
      if (candidate.usedMaxY > best.usedMaxY + 2.0) return false;
    }
  }
  // Next objective: preserve the widest sheet remnant.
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
  const localFlat = getLocalPointsFlat(part.localPoints);
  const localBb = getBoundingBoxFlat(localFlat, localFlat.length);
  const absPolyArea = Math.abs(signedPolygonArea(part.localPoints));
  const isCircular =
    part.corners.length === 0 &&
    Math.abs(localBb.width - localBb.height) < Math.min(localBb.width, localBb.height) * 0.08;

  let narrowAngleDeg = 0;
  let bestWidth = Infinity;
  let minAreaAngleDeg = 0;
  let bestArea = Infinity;

  if (!isCircular) {
    const { flat: fastFlat, len: fastLen } = simplifyFlatLoop(localFlat, localFlat.length, 16);
    for (let a = 0; a < 180; a += 15) {
      const rad = (a * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < fastLen; i += 2) {
        const px = fastFlat[i];
        const py = fastFlat[i + 1];
        const rx = px * cos - py * sin;
        const ry = px * sin + py * cos;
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
  if (!isMirrorSymmetric && localFlat.length >= 6) {
    const { flat: sampleFlat, len: sampleLen } = simplifyFlatLoop(localFlat, localFlat.length, 24);
    const twoCx = localBb.minX + localBb.maxX;
    const twoCy = localBb.minY + localBb.maxY;
    const tolSq = 1.5 * 1.5;
    let symX = true;
    let symY = true;
    const totalLen = localFlat.length;
    for (let s = 0; s < sampleLen; s += 2) {
      const spx = sampleFlat[s];
      const spy = sampleFlat[s + 1];
      if (symX) {
        const mx = twoCx - spx;
        let foundX = false;
        for (let i = 0; i < totalLen; i += 2) {
          const dx = localFlat[i] - mx;
          const dy = localFlat[i + 1] - spy;
          if (dx * dx + dy * dy <= tolSq) {
            foundX = true;
            break;
          }
        }
        if (!foundX) symX = false;
      }
      if (symY) {
        const my = twoCy - spy;
        let foundY = false;
        for (let i = 0; i < totalLen; i += 2) {
          const dx = localFlat[i] - spx;
          const dy = localFlat[i + 1] - my;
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
    // Pass 1 is always the baseline (largest bounding-box area first, narrow angles, top-biased).
    // Bottom-start layouts are rigidly shifted down to bottomMargin after packing so every
    // interlocking clearance is preserved while hugging the bottom edge & return corridor.
    { order: 'bbox-area', angleMode: 'narrow', fillBias: 'top' },
  ];

  if (canRotateFreely) {
    strategies.push(
      { order: 'concavity', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'top' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'alternating', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'min-area', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'width', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'bbox-area', angleMode: 'diagonal', fillBias: 'top' },
      { order: 'height', angleMode: 'narrow', fillBias: 'top' },
      { order: 'width', angleMode: 'min-area', fillBias: 'top' },
      // Fallbacks that still produce distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'min-area', fillBias: 'top' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else if (canRotate90) {
    strategies.push(
      { order: 'concavity', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'top' },
      { order: 'concavity', angleMode: 'alternating', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'alternating', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'rotated90', fillBias: 'top' },
      { order: 'width', angleMode: 'inverted180', fillBias: 'top' },
      { order: 'height', angleMode: 'narrow', fillBias: 'top' },
      { order: 'width', angleMode: 'rotated90', fillBias: 'top' },
      // Distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'rotated90', fillBias: 'top' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else {
    strategies.push(
      { order: 'concavity', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'narrow', fillBias: 'top' },
      { order: 'width', angleMode: 'narrow', fillBias: 'top' },
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'height', angleMode: 'narrow', fillBias: 'top' },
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

  let maxFlatLen = 0;
  const localFlatById = new Map<string, Float64Array>();
  for (const u of orderedUnlocked) {
    const lf = getLocalPointsFlat(u.localPoints);
    localFlatById.set(u.id, lf);
    if (lf.length > maxFlatLen) maxFlatLen = lf.length;
  }
  const workZeroFlat = new Float64Array(maxFlatLen);
  const workFastFlat = new Float64Array(28 * 2);
  const workCompactFlat = new Float64Array(maxFlatLen);
  const scratchBb: BoundingBox = { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 };

  let allPlacedExactProxy = true;
  for (const item of placed) {
    if (item.flatPts.length !== item.flatFastPts.length) {
      allPlacedExactProxy = false;
      break;
    }
  }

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

  const reserveReturnCorridor =
    !isTopStartEdge(settings.startEdge) && settings.returnToStart;
  const maxUnlockedHeight = orderedUnlocked.reduce(
    (m, u) => Math.max(m, metricsById.get(u.id)?.localBb.height ?? 0),
    0,
  );
  const desiredReturnBottomMargin = Math.max(margin, 8);
  const bottomMargin =
    reserveReturnCorridor && maxUnlockedHeight + desiredReturnBottomMargin + margin <= settings.bedHeight
      ? desiredReturnBottomMargin
      : margin;

  const isFreeExactOffset = (
    flatPts: Float64Array,
    flatLen: number,
    offX: number,
    offY: number,
    candidateBb: BoundingBox,
  ): boolean => {
    if (
      candidateBb.minX < margin - 0.6 ||
      candidateBb.minY < bottomMargin - 0.6 ||
      candidateBb.maxX > settings.bedWidth - margin + 0.6 ||
      candidateBb.maxY > settings.bedHeight - margin + 0.6
    ) {
      return false;
    }
    return !placedIndex.some(candidateBb, gap, (other) =>
      polygonsOverlapOrTooCloseFlat(
        flatPts,
        flatLen,
        offX,
        offY,
        candidateBb,
        other.flatPts,
        other.flatPts.length,
        0,
        0,
        other.bb,
        gap,
      ),
    );
  };

  const bedPad = margin - 0.5;
  const bottomBedPad = bottomMargin - 0.5;
  const isFreeTranslatedFast = (
    zeroFastFlat: Float64Array,
    fastLen: number,
    zeroBb: BoundingBox,
    cx: number,
    cy: number,
    fastGap = gap * 0.85,
  ): boolean => {
    const minX = zeroBb.minX + cx;
    const maxX = zeroBb.maxX + cx;
    const minY = zeroBb.minY + cy;
    const maxY = zeroBb.maxY + cy;
    if (
      minX < bedPad ||
      minY < bottomBedPad ||
      maxX > settings.bedWidth - bedPad ||
      maxY > settings.bedHeight - bedPad
    ) {
      return false;
    }
    scratchBb.minX = minX;
    scratchBb.maxX = maxX;
    scratchBb.minY = minY;
    scratchBb.maxY = maxY;
    scratchBb.width = zeroBb.width;
    scratchBb.height = zeroBb.height;
    return !placedIndex.some(scratchBb, gap, (other) =>
      polygonsOverlapOrTooCloseFlat(
        zeroFastFlat,
        fastLen,
        cx,
        cy,
        scratchBb,
        other.flatFastPts,
        other.flatFastPts.length,
        0,
        0,
        other.bb,
        fastGap,
      ),
    );
  };

  let usedMaxX = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxX), margin);
  let usedMaxY = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxY), margin);
  let unplacedCount = 0;
  let parkX = settings.bedWidth + 20;
  let rotChanges = 0;

  // Compact horizontally by shifting flat world coordinates in place (no trig or per-vertex allocations).
  const compactTowardOrigin = (part: PartContour, localFlat: Float64Array) => {
    const flatLen = localFlat.length;
    transformPointsFlat(localFlat, part.transform, workCompactFlat);
    const curBb = getBoundingBoxFlat(workCompactFlat, flatLen);
    let accShiftX = 0;
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const nextMinX = curBb.minX - step;
        if (nextMinX < margin - 0.6) break;
        scratchBb.minX = nextMinX;
        scratchBb.maxX = curBb.maxX - step;
        scratchBb.minY = curBb.minY;
        scratchBb.maxY = curBb.maxY;
        scratchBb.width = curBb.width;
        scratchBb.height = curBb.height;
        if (isFreeExactOffset(workCompactFlat, flatLen, accShiftX - step, 0, scratchBb)) {
          part.transform.x -= step;
          accShiftX -= step;
          curBb.minX = nextMinX;
          curBb.maxX = scratchBb.maxX;
          moved = true;
        }
      }
    }
  };

  // When Wire Start Point is along the top edge, slide each part snugly upward to stay close to the start point.
  const compactTowardTopEdge = (part: PartContour, localFlat: Float64Array) => {
    const flatLen = localFlat.length;
    transformPointsFlat(localFlat, part.transform, workCompactFlat);
    const curBb = getBoundingBoxFlat(workCompactFlat, flatLen);
    let accShiftY = 0;
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const nextMaxY = curBb.maxY + step;
        if (nextMaxY > settings.bedHeight - margin + 0.6) break;
        scratchBb.minX = curBb.minX;
        scratchBb.maxX = curBb.maxX;
        scratchBb.minY = curBb.minY + step;
        scratchBb.maxY = nextMaxY;
        scratchBb.width = curBb.width;
        scratchBb.height = curBb.height;
        if (isFreeExactOffset(workCompactFlat, flatLen, 0, accShiftY + step, scratchBb)) {
          part.transform.y += step;
          accShiftY += step;
          curBb.minY = scratchBb.minY;
          curBb.maxY = nextMaxY;
          moved = true;
        }
      }
    }
  };

  // When Wire Start Point is along the bottom edge, slide each part snugly downward while keeping the return corridor clear.
  const compactTowardBottomEdge = (part: PartContour, localFlat: Float64Array) => {
    const flatLen = localFlat.length;
    transformPointsFlat(localFlat, part.transform, workCompactFlat);
    const curBb = getBoundingBoxFlat(workCompactFlat, flatLen);
    let accShiftY = 0;
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const nextMinY = curBb.minY - step;
        if (nextMinY < bottomMargin - 0.6) break;
        scratchBb.minX = curBb.minX;
        scratchBb.maxX = curBb.maxX;
        scratchBb.minY = nextMinY;
        scratchBb.maxY = curBb.maxY - step;
        scratchBb.width = curBb.width;
        scratchBb.height = curBb.height;
        if (isFreeExactOffset(workCompactFlat, flatLen, 0, accShiftY - step, scratchBb)) {
          part.transform.y -= step;
          accShiftY -= step;
          curBb.minY = nextMinY;
          curBb.maxY = scratchBb.maxY;
          moved = true;
        }
      }
    }
  };

  const candFeats = new Float64Array(16);
  const otherFeats = new Float64Array(16);
  const pickFlatFeatures = (
    flat: Float64Array,
    flatLen: number,
    corners: { index: number }[],
    out: Float64Array,
  ): number => {
    const nVerts = flatLen >>> 1;
    if (nVerts === 0) return 0;
    let iMinX = 0;
    let iMaxX = 0;
    let iMinY = 0;
    let iMaxY = 0;
    for (let i = 1; i < nVerts; i++) {
      const x = flat[i * 2];
      const y = flat[i * 2 + 1];
      if (x < flat[iMinX * 2]) iMinX = i;
      if (x > flat[iMaxX * 2]) iMaxX = i;
      if (y < flat[iMinY * 2 + 1]) iMinY = i;
      if (y > flat[iMaxY * 2 + 1]) iMaxY = i;
    }
    const idxs = new Set<number>([iMinX, iMaxX, iMinY, iMaxY]);
    for (let c = 0; c < Math.min(4, corners.length); c++) {
      if (corners[c].index < nVerts) idxs.add(corners[c].index);
    }
    let outLen = 0;
    for (const idx of idxs) {
      out[outLen++] = flat[idx * 2];
      out[outLen++] = flat[idx * 2 + 1];
    }
    return outLen;
  };

  const shiftOffsets = [
    [gap, 0],
    [-gap, 0],
    [0, gap],
    [0, -gap],
    [gap, gap],
    [gap, -gap],
    [-gap, gap],
    [-gap, -gap],
  ] as const;

  for (let uIdx = 0; uIdx < orderedUnlocked.length; uIdx++) {
    const sourcePart = orderedUnlocked[uIdx];
    const p = clonedById.get(sourcePart.id)!;
    const localFlat = localFlatById.get(p.id)!;
    const zeroFlatLen = localFlat.length;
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
    } else if (settings.remnantSide !== 'left') {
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
    let bestAngleIdx = Infinity;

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
        transformPointsFlat(localFlat, zeroT, workZeroFlat);
        const { len: zeroFastLen } = simplifyFlatLoop(workZeroFlat, zeroFlatLen, 28, workFastFlat);
        const zeroBb = getBoundingBoxFlat(workZeroFlat, zeroFlatLen);
        const minCenterX = margin - zeroBb.minX;
        const maxCenterX = settings.bedWidth - margin - zeroBb.maxX;
        const minCenterY = bottomMargin - zeroBb.minY;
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

        const flipMargin = settings.allowMirroring && !metrics.isMirrorSymmetric ? flipIdx * 0.25 : 0;
        const rotPrefMargin = settings.rotationMode === 'locked' ? 0 : angIdx * 0.05;
        const allShapesExactProxy =
          zeroFlatLen === zeroFastLen && allPlacedExactProxy;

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
          const lockAlternating =
            angleMode === 'alternating' && bestAngleIdx === 0 && angIdx > 0;
          const breaksRowForSliver = Math.abs(primaryY - bestPrimaryY) >= 20;
          const widthTolerance = lockAlternating
            ? Math.max(5.0, gap)
            : breaksRowForSliver
              ? Math.max(2.0, gap * 0.5)
              : 1.0;
          const narrower = bbMaxX < bestRightmost - widthTolerance;
          if (lockAlternating) return narrower;
          const sameWidth = Math.abs(bbMaxX - bestRightmost) <= widthTolerance;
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
          bestAngleIdx = angIdx;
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
              if (!isFreeTranslatedFast(workFastFlat, zeroFastLen, zeroBb, nextCx, cy, gap)) break;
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
            scratchBb.minX = zeroBb.minX + testCx;
            scratchBb.maxX = zeroBb.maxX + testCx;
            scratchBb.minY = zeroBb.minY + cy;
            scratchBb.maxY = zeroBb.maxY + cy;
            scratchBb.width = zeroBb.width;
            scratchBb.height = zeroBb.height;
            if (isFreeExactOffset(workZeroFlat, zeroFlatLen, testCx, cy, scratchBb)) return testCx;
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
            bbMinY < bottomBedPad ||
            bbMaxX > settings.bedWidth - bedPad ||
            bbMaxY > settings.bedHeight - bedPad
          ) {
            return false;
          }
          if (!wouldAcceptCandidate(cx, cy)) return false;

          if (!isFreeTranslatedFast(workFastFlat, zeroFastLen, zeroBb, cx, cy, gap)) return false;

          if (!allShapesExactProxy) {
            scratchBb.minX = bbMinX;
            scratchBb.maxX = bbMaxX;
            scratchBb.minY = bbMinY;
            scratchBb.maxY = bbMaxY;
            scratchBb.width = zeroBb.width;
            scratchBb.height = zeroBb.height;
            if (!isFreeExactOffset(workZeroFlat, zeroFlatLen, cx, cy, scratchBb)) return false;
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
              if (!isFreeTranslatedFast(workFastFlat, zeroFastLen, zeroBb, cx, cy, gap)) continue;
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
          const candFeatLen = pickFlatFeatures(workFastFlat, zeroFastLen, p.corners, candFeats);
          for (let oi = 0; oi < placed.length; oi++) {
            const other = placed[oi];
            const otherFeatLen = pickFlatFeatures(other.flatFastPts, other.flatFastPts.length, [], otherFeats);
            for (let cf = 0; cf < candFeatLen; cf += 2) {
              const cpx = candFeats[cf];
              const cpy = candFeats[cf + 1];
              for (let ofi = 0; ofi < otherFeatLen; ofi += 2) {
                const baseX = otherFeats[ofi] - cpx;
                const baseY = otherFeats[ofi + 1] - cpy;
                for (let s = 0; s < shiftOffsets.length; s++) {
                  const x = baseX + shiftOffsets[s][0];
                  const y = baseY + shiftOffsets[s][1];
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
      compactTowardOrigin(p, localFlat);
      if (partFillBias === 'top') {
        compactTowardTopEdge(p, localFlat);
      } else {
        compactTowardBottomEdge(p, localFlat);
      }
    } else {
      // Does not fit: park it right of the bed so it is visible and blocks export.
      unplacedCount++;
      const preFlat = transformPointsFlat(localFlat, p.transform, workCompactFlat);
      const box = getBoundingBoxFlat(preFlat, zeroFlatLen);
      p.transform.x += parkX - box.minX;
      p.transform.y += margin - box.minY;
      parkX += box.width + gap;
      const unplacedFlat = transformPointsFlat(localFlat, p.transform);
      const unplacedItem: PlacedItem = {
        flatPts: unplacedFlat,
        flatFastPts: unplacedFlat,
        bb: getBoundingBoxFlat(unplacedFlat),
      };
      placed.push(unplacedItem);
      placedIndex.insert(unplacedItem, unplacedItem.bb);
      if (unplacedItem.flatPts.length !== unplacedItem.flatFastPts.length) allPlacedExactProxy = false;
      continue;
    }

    const finalFlat = transformPointsFlat(localFlat, p.transform);
    const finalBb = getBoundingBoxFlat(finalFlat);
    const { flat: flatFastPts } = simplifyFlatLoop(finalFlat, finalFlat.length, 28);
    if (finalFlat.length !== flatFastPts.length) allPlacedExactProxy = false;
    const placedItem: PlacedItem = { flatPts: finalFlat, flatFastPts, bb: finalBb };
    placed.push(placedItem);
    placedIndex.insert(placedItem, finalBb);
    usedMaxX = Math.max(usedMaxX, finalBb.maxX);
    usedMaxY = Math.max(usedMaxY, finalBb.maxY);
  }

  // Rigidly shift the entire unlocked layout down to bottomMargin for bottom-start sheets
  // so parts sit as close as possible to the start corner while preserving every interlocking
  // clearance and leaving the return-wire corridor clear.
  if (!isTopStartEdge(settings.startEdge) && lockedItems.length === 0 && unplacedCount === 0 && placed.length > 0) {
    const groupMinY = placed.reduce((m, item) => Math.min(m, item.bb.minY), Infinity);
    const shiftDownY = groupMinY - bottomMargin;
    if (shiftDownY > 0.1) {
      for (const u of orderedUnlocked) {
        const part = clonedById.get(u.id)!;
        part.transform.y -= shiftDownY;
      }
      usedMaxY -= shiftDownY;
    }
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

function preparePackingRunPlan(
  parts: PartContour[],
  settings: MachineSettings,
  maxPassesOverride?: number,
) {
  const loopPad =
    settings.cornerLoopMode !== 'none'
      ? Math.min(3.5, Math.max(0, settings.cornerLoopSizeMm || 0) * 0.65)
      : 0;
  const gap = Math.max(1, settings.clearanceMm + Math.max(0, settings.kerfWidthMm || 0) + loopPad);
  const margin = Math.max(4, Math.min(10, gap));

  const lockedItems: PlacedItem[] = [];
  const unlocked: PartContour[] = [];
  for (const p of parts) {
    if (p.locked) {
      const flatPts = transformPointsFlat(getLocalPointsFlat(p.localPoints), p.transform);
      const { flat: flatFastPts } = simplifyFlatLoop(flatPts, flatPts.length, 28);
      lockedItems.push({ flatPts, flatFastPts, bb: getBoundingBoxFlat(flatPts) });
    } else {
      unlocked.push(p);
    }
  }

  if (unlocked.length === 0) {
    return {
      gap,
      margin,
      lockedItems,
      unlocked,
      metricsById: new Map<string, PartNestingMetrics>(),
      plannedPasses: [] as Array<{
        strategyIndex: number;
        orderedUnlocked: PartContour[];
        angleMode: NestingAngleMode;
        fillBias: NestingFillBias;
      }>,
    };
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
  const plannedPasses: Array<{
    strategyIndex: number;
    orderedUnlocked: PartContour[];
    angleMode: NestingAngleMode;
    fillBias: NestingFillBias;
  }> = [];

  for (let sIdx = 0; sIdx < strategies.length; sIdx++) {
    if (plannedPasses.length >= maxPasses) break;
    const strategy = strategies[sIdx];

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

    plannedPasses.push({
      strategyIndex: plannedPasses.length,
      orderedUnlocked: cachedOrder.list,
      angleMode: strategy.angleMode,
      fillBias: strategy.fillBias,
    });
  }

  return {
    gap,
    margin,
    lockedItems,
    unlocked,
    metricsById,
    plannedPasses,
  };
}

export function getPackingStrategyIndices(
  parts: PartContour[],
  settings: MachineSettings,
  maxPassesOverride?: number,
): number[] {
  if (parts.every((p) => p.locked)) return [];
  const plan = preparePackingRunPlan(parts, settings, maxPassesOverride);
  return plan.plannedPasses.map((p) => p.strategyIndex);
}

export function runPackingStrategiesByIndices(
  parts: PartContour[],
  settings: MachineSettings,
  strategyIndices: number[],
  maxPassesOverride?: number,
): PackingStrategyTaskResult[] {
  const isLeftRemnant = settings.remnantSide === 'left';
  const workingParts = isLeftRemnant ? mirrorPartsHorizontal(parts, settings.bedWidth) : parts;
  const plan = preparePackingRunPlan(workingParts, settings, maxPassesOverride);
  if (plan.unlocked.length === 0) return [];
  const wanted = new Set(strategyIndices);
  const out: PackingStrategyTaskResult[] = [];
  for (const pass of plan.plannedPasses) {
    if (!wanted.has(pass.strategyIndex)) continue;
    const candidate = runPackingPass(
      workingParts,
      plan.lockedItems,
      pass.orderedUnlocked,
      plan.metricsById,
      settings,
      pass.angleMode,
      pass.fillBias,
      plan.gap,
      plan.margin,
    );
    const nativeParts = isLeftRemnant
      ? mirrorPartsHorizontal(candidate.parts, settings.bedWidth)
      : candidate.parts;
    const sig = nativeParts
      .map(
        (p) =>
          `${p.id}:${Math.round(p.transform.x / 5)}:${Math.round(p.transform.y / 5)}:${Math.round(p.transform.rotationDeg)}:${p.transform.flipX ? 1 : 0}`,
      )
      .join('|');
    out.push({
      strategyIndex: pass.strategyIndex,
      parts: nativeParts,
      score: candidate.score,
      sig,
    });
  }
  return out;
}

export function selectCandidateLayoutsFromPassResults(
  parts: PartContour[],
  passResults: Array<Pick<PackingStrategyTaskResult, 'strategyIndex' | 'parts' | 'score' | 'sig'>>,
  maxCandidates = 4,
  preferTopStart = false,
): PartContour[][] {
  const ordered = [...passResults].sort((a, b) => a.strategyIndex - b.strategyIndex);
  const results: Array<{ parts: PartContour[]; score: PackingScore; sig: string }> = [];
  for (const item of ordered) {
    if (!results.some((r) => r.sig === item.sig)) {
      results.push({ parts: item.parts, score: item.score, sig: item.sig });
    }
  }

  results.sort((a, b) =>
    isBetterPackingScore(a.score, b.score, preferTopStart)
      ? -1
      : isBetterPackingScore(b.score, a.score, preferTopStart)
        ? 1
        : 0,
  );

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

export function packUnlockedCandidateLayouts(
  parts: PartContour[],
  settings: MachineSettings,
  maxCandidates = 4,
  maxPassesOverride?: number,
): PartContour[][] {
  const isLeftRemnant = settings.remnantSide === 'left';
  const workingParts = isLeftRemnant ? mirrorPartsHorizontal(parts, settings.bedWidth) : parts;
  const plan = preparePackingRunPlan(workingParts, settings, maxPassesOverride);
  if (plan.unlocked.length === 0) {
    return [
      parts.map((p) => ({
        ...p,
        transform: { ...p.transform },
      })),
    ];
  }

  const passResults: PackingStrategyTaskResult[] = [];
  for (const pass of plan.plannedPasses) {
    const candidate = runPackingPass(
      workingParts,
      plan.lockedItems,
      pass.orderedUnlocked,
      plan.metricsById,
      settings,
      pass.angleMode,
      pass.fillBias,
      plan.gap,
      plan.margin,
    );
    const nativeParts = isLeftRemnant
      ? mirrorPartsHorizontal(candidate.parts, settings.bedWidth)
      : candidate.parts;
    const sig = nativeParts
      .map(
        (p) =>
          `${p.id}:${Math.round(p.transform.x / 5)}:${Math.round(p.transform.y / 5)}:${Math.round(p.transform.rotationDeg)}:${p.transform.flipX ? 1 : 0}`,
      )
      .join('|');
    passResults.push({
      strategyIndex: pass.strategyIndex,
      parts: nativeParts,
      score: candidate.score,
      sig,
    });
  }

  return selectCandidateLayoutsFromPassResults(
    parts,
    passResults,
    maxCandidates,
    isTopStartEdge(settings.startEdge),
  );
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
