export interface Point2D {
  x: number;
  y: number;
}

export interface BoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface CornerInfo {
  /** Index into localPoints / worldPoints */
  index: number;
  /** Exterior turning angle in degrees (0 = straight, 90 = square corner, 150 = acute spike) */
  turnAngleDeg: number;
  /** Interior angle in degrees (180 - turnAngleDeg) */
  interiorAngleDeg: number;
  /** Whether it meets the current minCornerAngle threshold */
  isSharp: boolean;
  /** Normalized outward bisector direction in local coords */
  outwardNormal: Point2D;
}

export interface PartTransform {
  x: number;
  y: number;
  rotationDeg: number;
  flipX: boolean;
  flipY: boolean;
}

export type PartSourceFormat = 'SVG' | 'DXF' | 'Sample';

export interface PartContour {
  id: string;
  name: string;
  source: PartSourceFormat;
  importGroupId?: string;
  importFileName?: string;
  /** User-created assembly group ID (parts sharing a groupId select/move/rotate/scale together) */
  groupId?: string;
  /** Optional display label for the assembly group (e.g. "Group 1") */
  groupName?: string;
  /** Closed polygon vertices centered around local origin (0,0), ordered CCW, in mm */
  localPoints: Point2D[];
  /** Optional inner cutout loops centered around the same local origin (0,0), ordered CW, in mm */
  localHoles?: Point2D[][];
  /** Original unoptimized transform for ghost overlay / reset */
  originalTransform: PartTransform;
  /** Current world transform on the machine bed (in mm) */
  transform: PartTransform;
  /** Sequence order index (0..n-1) */
  order: number;
  /** Locked parts keep their transform during Auto-Optimize */
  locked: boolean;
  /** Manually pinned entry corner index (index into localPoints) */
  pinnedEntryCornerIndex: number | null;
  /** Manually pinned exit corner index used in split_pass mode */
  pinnedExitCornerIndex: number | null;
  /** Directed custom travel waypoints keyed by the destination part ID */
  customTravelRoutes?: Record<string, Point2D[]>;
  /** Detected candidate corners (recomputed when corner angle threshold changes) */
  corners: CornerInfo[];
}

export type RotationMode = 'free' | 'step15' | 'step90' | 'locked';
export type CutStrategy = 'single_corner' | 'split_pass';
export type CornerLoopMode = 'none' | 'all' | 'sharp' | 'flat';
export type StartEdge = 'top-left' | 'bottom-left' | 'top-right' | 'bottom-right' | 'origin' | 'left' | 'right' | 'top' | 'bottom';
export type ImportUnit = 'auto' | 'mm' | 'cm' | 'in' | 'px96';
export type CanvasTool = 'select' | 'corner' | 'route' | 'pan';
export type AppView = 'workspace' | 'export' | 'samples';

export interface CustomTravelRouteEdit {
  fromPartId: string;
  toPartId: string;
  waypoints: Point2D[];
}

export type RemnantSide = 'left' | 'right';
export type CutDirection = 'cw' | 'ccw';
export type GridSnapAlignMode = 'center' | 'edges' | 'both';

export interface MachineSettings {
  bedWidth: number;
  bedHeight: number;
  clearanceMm: number;
  minCornerAngleDeg: number;
  rotationMode: RotationMode;
  allowMirroring: boolean;
  balanceGravityRotation: boolean;
  cutStrategy: CutStrategy;
  cornerLoopMode: CornerLoopMode;
  cornerLoopSizeMm: number;
  startEdge: StartEdge;
  returnToStart: boolean;
  respectPinnedCorners: boolean;
  feedRateMmPerSec: number;
  gridSnapMm: number;
  snapEnabled: boolean;
  gridSnapAlign: GridSnapAlignMode;
  includeBedBoundsInExport: boolean;
  includeRefPartsInExport: boolean;
  kerfWidthMm: number;
  leadInRampMm: number;
  remnantSide: RemnantSide;
  minRemnantWidthMm: number;
  includeRemnantCut: boolean;
}

export type SegmentKind = 'lead_in' | 'perimeter' | 'bridge' | 'slit' | 'loop' | 'return' | 'remnant_cut';

export interface ToolpathSegment {
  kind: SegmentKind;
  points: Point2D[];
  lengthMm: number;
  startDistMm: number;
  endDistMm: number;
  partId?: string;
  partName?: string;
  /** True when routed around other parts to avoid crossing Styrodur */
  detoured?: boolean;
  /** True when no safe continuous route could be found for this transition */
  blocked?: boolean;
}

export type EntryCornerStatus = 'sharp' | 'pinned_sharp' | 'pinned_smooth' | 'fallback_smooth';

export interface PartPathReport {
  partId: string;
  partName: string;
  order: number;
  entryCornerIndex: number;
  exitCornerIndex: number;
  entryStatus: EntryCornerStatus;
  entryPoint: Point2D;
  exitPoint: Point2D;
  centerOfGravity: Point2D;
  turnAngleDeg: number;
  perimeterMm: number;
  cutDirection: CutDirection;
  finishSegmentKind?: 'bottom_horizontal' | 'vertical' | 'none';
  holeCutDirections?: CutDirection[];
  momentArmXMm: number;
  upperHalfFinish: boolean;
}

export interface ComputedToolpath {
  segments: ToolpathSegment[];
  /** Flattened continuous polyline for export and fast canvas rendering */
  polyline: Point2D[];
  /** Cumulative distance at each vertex of polyline */
  cumulativeDist: number[];
  startPoint: Point2D;
  endPoint: Point2D;
  totalLengthMm: number;
  cutLengthMm: number;
  bridgeLengthMm: number;
  leadInLengthMm: number;
  returnLengthMm: number;
  remnantCutLengthMm: number;
  partReports: PartPathReport[];
  sharpEntryCount: number;
  detourCount: number;
  unroutedTravelCount: number;
  holeCount: number;
  totalParts: number;
  estimatedTimeSec: number;
  avgMomentArmXMm: number;
  maxMomentArmXMm: number;
  upperHalfFinishCount: number;
  remnantSide: RemnantSide;
  remnantWidthMm: number;
  remnantHeightMm: number;
  usedStripWidthMm: number;
  remnantMeetsMinWidth: boolean;
}

export interface BridgeCrossingIssue {
  segmentIndex: number;
  crossedPartId: string;
  crossedPartName: string;
  from: Point2D;
  to: Point2D;
}

export interface OverlapPairIssue {
  partAId: string;
  partBId: string;
  partAName: string;
  partBName: string;
}

export interface CutPathClearanceIssue {
  previousSegmentIndex: number;
  segmentIndex: number;
  previousPartName?: string;
  partName?: string;
  clearanceMm: number;
}

export interface UpperPartFirstViolation {
  partId: string;
  partName: string;
  earlierPartId: string;
  earlierPartName: string;
}

export interface VerticalSlitViolation {
  partId: string;
  partName: string;
  holeIndex: number;
}

export interface UncompletedPartWirePassViolation {
  partId: string;
  partName: string;
  crossingSegmentIndex: number;
}

export interface TopFinishViolation {
  partId: string;
  partName: string;
  maxY: number;
  finishY: number;
  dropMm: number;
}

export interface ValidationResult {
  outOfBoundsPartIds: string[];
  overlappingPairs: OverlapPairIssue[];
  bridgeCrossings: BridgeCrossingIssue[];
  cutPathClearanceIssues: CutPathClearanceIssue[];
  upperPartFirstViolations: UpperPartFirstViolation[];
  topFinishViolations: TopFinishViolation[];
  verticalSlitViolations: VerticalSlitViolation[];
  uncompletedPartWirePassViolations: UncompletedPartWirePassViolation[];
  unroutedTravelCount: number;
  smoothFallbackPartIds: string[];
  avgMomentArmXMm: number;
  maxMomentArmXMm: number;
  isValid: boolean;
}

export interface LayerVisibility {
  parts: boolean;
  corners: boolean;
  bridges: boolean;
  directionArrows: boolean;
  ghostOriginal: boolean;
  labels: boolean;
  centerOfGravity: boolean;
}

export interface OptimizationSummary {
  beforeBridgeMm: number;
  afterBridgeMm: number;
  beforeTotalMm: number;
  afterTotalMm: number;
  beforeSharpCount: number;
  afterSharpCount: number;
  beforeCrossings: number;
  afterCrossings: number;
  totalParts: number;
  elapsedMs: number;
  beforeAvgMomentMm?: number;
  afterAvgMomentMm?: number;
  beforeMaxMomentMm?: number;
  afterMaxMomentMm?: number;
}

export interface SampleSet {
  id: string;
  title: string;
  category: string;
  description: string;
  partCount: number;
  holeCount?: number;
  bedPreset: { width: number; height: number };
  buildParts: (minCornerAngleDeg: number) => PartContour[];
}

export const MIN_FEED_RATE_CM_PER_MIN = 1;
export const DEFAULT_FEED_RATE_CM_PER_MIN = 60;
export const MAX_FEED_RATE_CM_PER_MIN = 200; // 200 cm/min machine limit
export const MIN_FEED_RATE_MM_PER_SEC = MIN_FEED_RATE_CM_PER_MIN / 6;
export const MAX_FEED_RATE_MM_PER_SEC = MAX_FEED_RATE_CM_PER_MIN / 6; // 33.33 mm/s

export function isTopStartEdge(startEdge: StartEdge): boolean {
  return startEdge === 'top-left' || startEdge === 'top-right' || startEdge === 'top';
}

export function isRightStartEdge(startEdge: StartEdge): boolean {
  return startEdge === 'top-right' || startEdge === 'bottom-right' || startEdge === 'right';
}

export function getDefaultRemnantSideForStartEdge(startEdge: StartEdge): RemnantSide {
  return isRightStartEdge(startEdge) ? 'left' : 'right';
}

export const DEFAULT_MACHINE_SETTINGS: MachineSettings = {
  bedWidth: 1150,
  bedHeight: 550,
  clearanceMm: 5,
  minCornerAngleDeg: 10,
  rotationMode: 'step15',
  allowMirroring: false,
  balanceGravityRotation: true,
  cutStrategy: 'single_corner',
  cornerLoopMode: 'none',
  cornerLoopSizeMm: 2.5,
  startEdge: 'bottom-left',
  returnToStart: true,
  respectPinnedCorners: true,
  feedRateMmPerSec: DEFAULT_FEED_RATE_CM_PER_MIN / 6,
  gridSnapMm: 5,
  snapEnabled: false,
  gridSnapAlign: 'center',
  includeBedBoundsInExport: false,
  includeRefPartsInExport: false,
  kerfWidthMm: 0,
  leadInRampMm: 0,
  remnantSide: 'right',
  minRemnantWidthMm: 0,
  includeRemnantCut: false,
};

export const DEFAULT_CANVAS_TOOL: CanvasTool = 'pan';

export const DEFAULT_LAYERS: LayerVisibility = {
  parts: true,
  corners: true,
  bridges: true,
  directionArrows: true,
  labels: true,
  centerOfGravity: true,
  ghostOriginal: false,
};
