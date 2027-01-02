import type { BoundingBox, GridSnapAlignMode, Point2D } from '../types/cad';

export const GRID_INTERVAL_PRESETS = [1, 2, 5, 10, 25, 50] as const;
export const MIN_GRID_SNAP_MM = 0.5;
export const MAX_GRID_SNAP_MM = 250;

export interface GridDisplayMetrics {
  /** Configured base snap interval in mm */
  snapStep: number;
  /** Minor grid line spacing in mm (equals snapStep when spacing >= 7 px, else a clean multiple) */
  minor: number;
  /** Major labeled grid & ruler spacing in mm */
  major: number;
  /** Whether snap intersection dots are sparse enough (>= 12 px) to render crisply */
  showSnapDots: boolean;
}

export interface SnapGuideAxis {
  coordMm: number;
  kind: 'center' | 'min' | 'max';
}

export interface GridSnapMoveResult {
  deltaX: number;
  deltaY: number;
  guideX: SnapGuideAxis | null;
  guideY: SnapGuideAxis | null;
}

export function clampGridSnapMm(value: number, fallback = 5): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  const clamped = Math.max(MIN_GRID_SNAP_MM, Math.min(MAX_GRID_SNAP_MM, value));
  return Math.round(clamped * 100) / 100;
}

export function formatGridStepLabel(stepMm: number): string {
  const clean = clampGridSnapMm(stepMm);
  return Number.isInteger(clean) ? String(clean) : String(Number(clean.toFixed(2)));
}

export function snapCoordinate(valueMm: number, gridStepMm: number): number {
  const step = clampGridSnapMm(gridStepMm);
  const snapped = Math.round(valueMm / step) * step;
  if (Math.abs(snapped) < 1e-9) return 0;
  return Math.round(snapped * 1000) / 1000;
}

export function snapPointToGrid(point: Point2D, gridStepMm: number): Point2D {
  return {
    x: snapCoordinate(point.x, gridStepMm),
    y: snapCoordinate(point.y, gridStepMm),
  };
}

/**
 * Picks harmonic major and minor bed grid steps tied directly to the user's configured
 * grid interval (`gridSnapMm`). When zoomed out so `gridSnapMm` lines would crowd under
 * 7 px, minor steps up by clean multiples (2x, 5x, 10x...) of `gridSnapMm`.
 */
export function computeGridDisplayStep(
  scalePxPerMm: number,
  gridSnapMm: number,
): GridDisplayMetrics {
  const snapStep = clampGridSnapMm(gridSnapMm);
  const safeScale = Math.max(0.2, scalePxPerMm);

  const minorMultipliers = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500];
  let minor = snapStep;
  for (const mul of minorMultipliers) {
    const candidate = snapStep * mul;
    if (candidate * safeScale >= 7) {
      minor = candidate;
      break;
    }
  }

  // Prefer natural metric subdivisions (2x for 50-based steps, 4x for 25-based steps, else 5x/10x)
  const isQuarterMetric = Math.abs((minor / 25) - Math.round(minor / 25)) < 1e-6 && Math.round(minor / 25) % 2 === 1;
  const isHalfMetric = Math.abs((minor / 50) - Math.round(minor / 50)) < 1e-6 && Math.round(minor / 50) % 2 === 1;
  const majorMultipliers = isHalfMetric
    ? [2, 5, 10, 20, 50, 100]
    : isQuarterMetric
      ? [4, 10, 20, 40, 100]
      : [5, 10, 20, 50, 100, 200];

  let major = minor * majorMultipliers[majorMultipliers.length - 1];
  for (const mul of majorMultipliers) {
    const candidate = minor * mul;
    if (candidate * safeScale >= 56) {
      major = candidate;
      break;
    }
  }

  return {
    snapStep,
    minor,
    major,
    showSnapDots: snapStep * safeScale >= 12,
  };
}

function snapAxisWithCandidates(
  rawDelta: number,
  anchorOrigCoord: number,
  origMin: number | null,
  origMax: number | null,
  gridStepMm: number,
  alignMode: GridSnapAlignMode,
): { delta: number; guide: SnapGuideAxis } {
  const candidates: Array<{ kind: 'center' | 'min' | 'max'; rawCoord: number; priority: number }> = [];

  if (alignMode === 'center' || alignMode === 'both' || origMin === null || origMax === null) {
    candidates.push({
      kind: 'center',
      rawCoord: anchorOrigCoord + rawDelta,
      priority: 0,
    });
  }

  if ((alignMode === 'edges' || alignMode === 'both') && origMin !== null && origMax !== null) {
    candidates.push(
      { kind: 'min', rawCoord: origMin + rawDelta, priority: 1 },
      { kind: 'max', rawCoord: origMax + rawDelta, priority: 2 },
    );
  }

  let best = {
    kind: candidates[0].kind,
    snapped: snapCoordinate(candidates[0].rawCoord, gridStepMm),
    diff: 0,
    absErr: Number.POSITIVE_INFINITY,
    priority: candidates[0].priority,
  };

  for (const c of candidates) {
    const snapped = snapCoordinate(c.rawCoord, gridStepMm);
    const diff = snapped - c.rawCoord;
    const absErr = Math.abs(diff);
    if (
      absErr < best.absErr - 1e-6 ||
      (Math.abs(absErr - best.absErr) <= 1e-6 && c.priority < best.priority)
    ) {
      best = {
        kind: c.kind,
        snapped,
        diff,
        absErr,
        priority: c.priority,
      };
    }
  }

  return {
    delta: rawDelta + best.diff,
    guide: { coordMm: best.snapped, kind: best.kind },
  };
}

/**
 * Computes the snapped drag delta along X and Y independently, supporting center alignment,
 * bounding-edge alignment (`minX/maxX`, `minY/maxY`), or automatic closest-reference alignment.
 */
export function computeGridSnapMove(params: {
  rawDeltaX: number;
  rawDeltaY: number;
  anchorOrig: Point2D;
  origBounds: Pick<BoundingBox, 'minX' | 'maxX' | 'minY' | 'maxY'> | null;
  gridSnapMm: number;
  alignMode: GridSnapAlignMode;
}): GridSnapMoveResult {
  const { rawDeltaX, rawDeltaY, anchorOrig, origBounds, gridSnapMm, alignMode } = params;
  const xSnap = snapAxisWithCandidates(
    rawDeltaX,
    anchorOrig.x,
    origBounds ? origBounds.minX : null,
    origBounds ? origBounds.maxX : null,
    gridSnapMm,
    alignMode,
  );
  const ySnap = snapAxisWithCandidates(
    rawDeltaY,
    anchorOrig.y,
    origBounds ? origBounds.minY : null,
    origBounds ? origBounds.maxY : null,
    gridSnapMm,
    alignMode,
  );
  return {
    deltaX: xSnap.delta,
    deltaY: ySnap.delta,
    guideX: xSnap.guide,
    guideY: ySnap.guide,
  };
}
