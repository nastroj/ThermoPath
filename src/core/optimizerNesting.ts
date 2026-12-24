import type {
  BoundingBox,
  MachineSettings,
  PartContour,
  PartTransform,
  Point2D,
} from '../types/cad';
import {
  bboxesOverlap,
  getBoundingBox,
  getWorldPoints,
  isPolygonInBed,
  polygonsOverlapOrTooClose,
  signedPolygonArea,
} from './geometry';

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

type NestingOrderKey = 'bbox-area' | 'max-dim' | 'poly-area' | 'height' | 'width';
type NestingAngleMode = 'narrow' | 'min-area' | 'diagonal' | 'rotated90';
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
  narrowAngleDeg: number;
  minAreaAngleDeg: number;
}

interface PlacedItem {
  pts: Point2D[];
  fastPts: Point2D[];
  bb: BoundingBox;
}

interface PackingScore {
  unplacedCount: number;
  usedMaxX: number;
  usedMaxY: number;
  area: number;
  rotChanges: number;
}

function isBetterPackingScore(candidate: PackingScore, best: PackingScore): boolean {
  if (candidate.unplacedCount !== best.unplacedCount) {
    return candidate.unplacedCount < best.unplacedCount;
  }
  // Primary objective: preserve the widest right-hand sheet remnant.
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

  return { localBb, absPolyArea, isCircular, narrowAngleDeg, minAreaAngleDeg };
}

function getNestingAngles(
  part: PartContour,
  metrics: PartNestingMetrics,
  settings: MachineSettings,
  angleMode: NestingAngleMode,
): number[] {
  if (settings.rotationMode === 'locked') return [part.transform.rotationDeg];
  if (metrics.isCircular) return [0];

  if (settings.rotationMode === 'step90') {
    return angleMode === 'rotated90' ? [90, 270, 0, 180] : [0, 90, 180, 270];
  }

  if (angleMode === 'rotated90') {
    return [90, 270, 0, 180];
  }

  if (angleMode === 'min-area') {
    const a = metrics.minAreaAngleDeg;
    return Array.from(new Set<number>([a, (a + 90) % 360, (a + 180) % 360, (a + 270) % 360, 0, 180]));
  }

  if (angleMode === 'diagonal') {
    const a = metrics.minAreaAngleDeg;
    return Array.from(new Set<number>([45, 135, 225, 315, a, (a + 180) % 360]));
  }

  // Default ('narrow'): orthogonal set + narrowest horizontal width for tight vertical columns
  return Array.from(
    new Set<number>([0, 90, 180, 270, metrics.narrowAngleDeg, (metrics.narrowAngleDeg + 180) % 360]),
  );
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
    return Math.abs(diff) > 1e-6 ? diff : a.order - b.order;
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
  const maxPasses = unlockedCount <= 20 ? 6 : unlockedCount <= 50 ? 4 : 3;

  const strategies: NestingStrategy[] = [
    // Pass 1 is always the baseline (largest bounding-box area first, narrow angles, top-fill).
    { order: 'bbox-area', angleMode: 'narrow', fillBias: 'top' },
  ];

  if (canRotateFreely) {
    strategies.push(
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'min-area', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'diagonal', fillBias: 'bottom' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'min-area', fillBias: 'top' },
      // Fallbacks that still produce distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'min-area', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else if (canRotate90) {
    strategies.push(
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'rotated90', fillBias: 'bottom' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'rotated90', fillBias: 'top' },
      // Distinct layouts when all parts are identical shapes
      { order: 'bbox-area', angleMode: 'rotated90', fillBias: 'bottom' },
      { order: 'bbox-area', angleMode: 'narrow', fillBias: 'bottom' },
    );
  } else {
    strategies.push(
      { order: 'max-dim', angleMode: 'narrow', fillBias: 'top' },
      { order: 'poly-area', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'height', angleMode: 'narrow', fillBias: 'bottom' },
      { order: 'width', angleMode: 'narrow', fillBias: 'top' },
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

  let usedMaxX = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxX), margin);
  let usedMaxY = lockedItems.reduce((m, o) => Math.max(m, o.bb.maxY), margin);
  let unplacedCount = 0;
  let parkX = settings.bedWidth + 20;
  let rotChanges = 0;

  // Compact horizontally without undoing the vertical spread that preserves sheet width.
  const compactTowardOrigin = (part: PartContour) => {
    for (const step of [12, 4, 1]) {
      let moved = true;
      let guard = 0;
      while (moved && guard < 20) {
        moved = false;
        guard++;
        const testT: PartTransform = {
          ...part.transform,
          x: part.transform.x - step,
        };
        const pts = getWorldPoints(part, testT);
        const bb = getBoundingBox(pts);
        if (isFreeExact(pts, bb)) {
          part.transform.x = testT.x;
          moved = true;
        }
      }
    }
  };

  for (const sourcePart of orderedUnlocked) {
    const p = clonedById.get(sourcePart.id)!;
    const metrics = metricsById.get(p.id)!;
    const angles = getNestingAngles(p, metrics, settings, angleMode);
    const flipOptions =
      settings.allowMirroring && !metrics.isCircular
        ? [p.transform.flipX, !p.transform.flipX]
        : [p.transform.flipX];

    let bestAngle = p.transform.rotationDeg;
    let bestFlipX = p.transform.flipX;
    let bestX = margin;
    let bestY = margin;
    let hasBestCandidate = false;
    let bestRightmost = Infinity;
    let bestPrimaryY = fillBias === 'top' ? -Infinity : Infinity;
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
        const searchMaxX = Math.min(
          maxCenterX,
          Math.max(minCenterX + 40, usedMaxX - zeroBb.minX + gap + 40),
        );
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
          if (fillBias === 'top') {
            const aTopmost = Math.max(usedMaxY, zeroBb.maxY + a);
            const bTopmost = Math.max(usedMaxY, zeroBb.maxY + b);
            return bTopmost - aTopmost || a - b;
          }
          return a - b;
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

          const flipMargin = flipX !== p.transform.flipX ? 0.5 : 0;
          const rotChangeMargin = Math.abs(ang - p.transform.rotationDeg) > 0.5 ? 0.2 : 0;
          const primaryY = fillBias === 'top' ? bbMaxY : bbMinY;
          const tieBreak = bbMinY * 0.25 + bbMinX * 0.25 + flipMargin + rotChangeMargin;

          if (hasBestCandidate) {
            const narrower = bbMaxX < bestRightmost - 0.1;
            const sameWidth = Math.abs(bbMaxX - bestRightmost) <= 0.1;
            const betterY =
              fillBias === 'top'
                ? primaryY > bestPrimaryY + 0.1
                : primaryY < bestPrimaryY - 0.1;
            const sameY = Math.abs(primaryY - bestPrimaryY) <= 0.1;
            if (
              !narrower &&
              !(sameWidth && (betterY || (sameY && tieBreak < bestTieBreak - 1e-6)))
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
          bestPrimaryY = primaryY;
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
              if (aRightmost !== bRightmost) return aRightmost - bRightmost;
              if (fillBias === 'top') {
                const aTopmost = Math.max(usedMaxY, zeroBb.maxY + a.y);
                const bTopmost = Math.max(usedMaxY, zeroBb.maxY + b.y);
                if (aTopmost !== bTopmost) return bTopmost - aTopmost;
              }
              return a.y - b.y || a.x - b.x;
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
      placed.push({ pts: getWorldPoints(p), fastPts: getWorldPoints(p), bb: getBoundingBox(getWorldPoints(p)) });
      continue;
    }

    const finalPts = getWorldPoints(p);
    const finalBb = getBoundingBox(finalPts);
    placed.push({ pts: finalPts, fastPts: simplifyLoop(finalPts, 18), bb: finalBb });
    usedMaxX = Math.max(usedMaxX, finalBb.maxX);
    usedMaxY = Math.max(usedMaxY, finalBb.maxY);
  }

  return {
    parts: cloned,
    score: {
      unplacedCount,
      usedMaxX,
      usedMaxY,
      area: usedMaxX * usedMaxY,
      rotChanges,
    },
  };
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
  const gap = Math.max(1, settings.clearanceMm + Math.max(0, settings.kerfWidthMm || 0));
  const margin = Math.max(4, Math.min(10, gap));

  const lockedItems: PlacedItem[] = [];
  const unlocked: PartContour[] = [];
  for (const p of parts) {
    if (p.locked) {
      const pts = getWorldPoints(p);
      lockedItems.push({ pts, fastPts: simplifyLoop(pts, 18), bb: getBoundingBox(pts) });
    } else {
      unlocked.push(p);
    }
  }

  if (unlocked.length === 0) {
    return parts.map((p) => ({
      ...p,
      transform: { ...p.transform },
    }));
  }

  const metricsById = new Map<string, PartNestingMetrics>();
  let hasNonCircular = false;
  for (const p of unlocked) {
    const m = computePartMetrics(p);
    metricsById.set(p.id, m);
    if (!m.isCircular) hasNonCircular = true;
  }

  const { strategies, maxPasses } = buildNestingStrategies(
    unlocked.length,
    settings,
    hasNonCircular,
  );
  const seenConfigs = new Set<string>();
  const orderCache = new Map<NestingOrderKey, { list: PartContour[]; sig: string }>();

  let bestParts: PartContour[] | null = null;
  let bestScore: PackingScore | null = null;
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

    if (!bestScore || isBetterPackingScore(candidate.score, bestScore)) {
      bestScore = candidate.score;
      bestParts = candidate.parts;
    }
  }

  return (
    bestParts ??
    parts.map((p) => ({
      ...p,
      transform: { ...p.transform },
    }))
  );
}
