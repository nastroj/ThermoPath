import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  CanvasTool,
  ComputedToolpath,
  CustomTravelRouteEdit,
  LayerVisibility,
  MachineSettings,
  PartContour,
  Point2D,
  ValidationResult,
} from '../types/cad';
import {
  computeRemnantMetrics,
  dist,
  getBoundingBox,
  getCandidateCorners,
  getOriginalWorldHoles,
  getOriginalWorldPoints,
  getPartCenterOfGravity,
  getWorldHoles,
  getWorldPoints,
  isPointInPolygon,
  normalizeAngleDeg,
  samplePointAtDistance,
} from '../core/geometry';
import {
  doesMarqueeIntersectPart,
  getCommonGroupInfo,
  getSelectionBounds,
  getTargetSelectionIds,
} from '../core/assembly';

import {
  computeGridDisplayStep,
  computeGridSnapMove,
  formatGridStepLabel,
  snapPointToGrid,
  type SnapGuideAxis,
} from '../core/gridSnap';

interface DraftingCanvasProps {
  parts: PartContour[];
  selectedPartIds: string[];
  multiSelectMode: boolean;
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  activeTool: CanvasTool;
  layers: LayerVisibility;
  simulationDistMm: number;
  isSimulating: boolean;
  onChangeTool: (tool: CanvasTool) => void;
  onToggleSnap?: () => void;
  onSelectPart: (partId: string | null) => void;
  onToggleSelectPart: (partId: string) => void;
  onSelectPartIds: (partIds: string[]) => void;
  onSetMultiSelectMode: (active: boolean) => void;
  onBatchUpdatePartTransforms: (updates: Record<string, Partial<PartContour['transform']>>) => void;
  onUpdatePartTransform: (partId: string, patch: Partial<PartContour['transform']>) => void;
  onBeginDragHistory: () => void;
  onPinCorner: (partId: string, cornerIndex: number, asExit: boolean) => void;
  routeEdit: CustomTravelRouteEdit | null;
  onAddRouteWaypoint: (point: Point2D) => boolean;
  onRemoveLastRouteWaypoint: () => void;
  onFinishTravelRoute: (action: 'save' | 'clear' | 'cancel') => void;
  zoomActionsRef?: { current: { zoomIn: () => void; zoomOut: () => void; fitBed: () => void } | null };
  fitBedTrigger?: number;
  onZoomScaleChange?: (scale: number) => void;
  autoRotatePortrait?: boolean;
  onIsPortraitChange?: (isPortrait: boolean) => void;
}

interface ViewState {
  scale: number; // px per mm
  panX: number; // screen px offset of world origin (0,0)
  panY: number;
}

const RULER_SIZE = 26;
const MIN_ZOOM_SCALE = 0.2;

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point2D,
  to: Point2D,
  size: number,
  color: string,
) {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.save();
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - size * Math.cos(ang - 0.42), to.y - size * Math.sin(ang - 0.42));
  ctx.lineTo(to.x - size * Math.cos(ang + 0.42), to.y - size * Math.sin(ang + 0.42));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function addRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.max(0, Math.min(radius, width * 0.5, height * 0.5));
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, r);
    return;
  }

  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.arcTo(x + width, y, x + width, y + r, r);
  ctx.lineTo(x + width, y + height - r);
  ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
  ctx.lineTo(x + r, y + height);
  ctx.arcTo(x, y + height, x, y + height - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

export function DraftingCanvas({
  parts,
  selectedPartIds,
  multiSelectMode,
  settings,
  toolpath,
  validation,
  activeTool,
  layers,
  simulationDistMm,
  isSimulating,
  onChangeTool,
  onToggleSnap,
  onSelectPart,
  onToggleSelectPart,
  onSelectPartIds,
  onSetMultiSelectMode,
  onBatchUpdatePartTransforms,
  onUpdatePartTransform,
  onBeginDragHistory,
  onPinCorner,
  routeEdit,
  onAddRouteWaypoint,
  onRemoveLastRouteWaypoint,
  onFinishTravelRoute,
  zoomActionsRef,
  fitBedTrigger = 0,
  onZoomScaleChange,
  autoRotatePortrait = true,
  onIsPortraitChange,
}: DraftingCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 900, height: 560 });
  const [hasMeasuredSize, setHasMeasuredSize] = useState(false);
  const [view, setView] = useState<ViewState>({ scale: 0.65, panX: 64, panY: 500 });
  const [cursorMm, setCursorMm] = useState<Point2D | null>(null);
  const [hoverCorner, setHoverCorner] = useState<{
    partId: string;
    cornerIndex: number;
    turnAngleDeg: number;
    isSharp: boolean;
    screenPt: Point2D;
  } | null>(null);
  const [routeFeedback, setRouteFeedback] = useState<string | null>(null);
  const [spacePressed, setSpacePressed] = useState(false);
  const [marqueeBox, setMarqueeBox] = useState<{
    startMm: Point2D;
    currentMm: Point2D;
    additive: boolean;
    baseIds: string[];
  } | null>(null);
  const [longPressPulse, setLongPressPulse] = useState<Point2D | null>(null);
  const [activeSnapGuide, setActiveSnapGuide] = useState<{
    x: SnapGuideAxis | null;
    y: SnapGuideAxis | null;
  } | null>(null);
  const hasUserAdjustedViewRef = useRef(false);
  const isPortraitPhone = size.width < 640 && size.height > size.width;
  const rotatePortraitView = Boolean(autoRotatePortrait);
  const viewWidth = rotatePortraitView ? size.height : size.width;
  const viewHeight = rotatePortraitView ? size.width : size.height;

  const selectedSet = useMemo(() => new Set(selectedPartIds), [selectedPartIds]);
  const selectedParts = useMemo(
    () => parts.filter((p) => selectedSet.has(p.id)),
    [parts, selectedSet],
  );
  const selectionBounds = useMemo(
    () => getSelectionBounds(parts, selectedPartIds),
    [parts, selectedPartIds],
  );
  const commonGroup = useMemo(
    () => getCommonGroupInfo(parts, selectedPartIds),
    [parts, selectedPartIds],
  );

  // Playback and pointer movement redraw the canvas frequently. Reuse world
  // geometry until the parts change, independently of the current view.
  const partGeometry = useMemo(() => new Map(parts.map((part) => {
    const points = getWorldPoints(part);
    const corners = getCandidateCorners(part);
    return [part, {
      points,
      holes: getWorldHoles(part),
      bounds: getBoundingBox(points),
      corners,
      cornerByIndex: new Map(corners.map((corner) => [corner.index, corner])),
    }] as const;
  })), [parts]);
  const sortedParts = useMemo(() => [...parts].sort((a, b) => a.order - b.order), [parts]);
  const marqueePreviewSet = useMemo(() => {
    if (!marqueeBox) return null;
    const minX = Math.min(marqueeBox.startMm.x, marqueeBox.currentMm.x);
    const maxX = Math.max(marqueeBox.startMm.x, marqueeBox.currentMm.x);
    const minY = Math.min(marqueeBox.startMm.y, marqueeBox.currentMm.y);
    const maxY = Math.max(marqueeBox.startMm.y, marqueeBox.currentMm.y);
    const hits = new Set<string>(marqueeBox.additive ? marqueeBox.baseIds : []);
    for (const part of parts) {
      const geo = partGeometry.get(part);
      if (!geo) continue;
      if (doesMarqueeIntersectPart(geo.points, geo.bounds, minX, minY, maxX, maxY)) {
        for (const id of getTargetSelectionIds(parts, part.id)) {
          hits.add(id);
        }
      }
    }
    return hits;
  }, [marqueeBox, parts, partGeometry]);

  const drawingIndexes = useMemo(() => {
    const overlap = new Set<string>();
    for (const pair of validation.overlappingPairs) {
      overlap.add(pair.partAId);
      overlap.add(pair.partBId);
    }
    return {
      overlap,
      outOfBounds: new Set(validation.outOfBoundsPartIds),
      crossings: new Set(validation.bridgeCrossings.map((c) => c.segmentIndex)),
      reports: new Map(toolpath.partReports.map((r) => [r.partId, r])),
    };
  }, [validation, toolpath.partReports]);

  useEffect(() => {
    onIsPortraitChange?.(isPortraitPhone);
  }, [isPortraitPhone, onIsPortraitChange]);

  const longPressTimerRef = useRef<number | null>(null);
  const longPressStateRef = useRef<{
    pointerId: number;
    startScreenX: number;
    startScreenY: number;
    partId: string;
    prevSelectedIds: string[];
    triggered: boolean;
  } | null>(null);

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStateRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  const activePointersRef = useRef<Map<number, Point2D>>(new Map());
  const dragRef = useRef<
    | { kind: 'none' }
    | { kind: 'pan'; startX: number; startY: number; startPanX: number; startPanY: number }
    | {
        kind: 'pinch';
        startDist: number;
        startMid: Point2D;
        startScale: number;
        startPanX: number;
        startPanY: number;
      }
    | {
        kind: 'move';
        anchorId: string;
        startMm: Point2D;
        startScreenX: number;
        startScreenY: number;
        hasMoved: boolean;
        toggleOnClickPartId?: string;
        snapshots: { id: string; origX: number; origY: number }[];
        origBounds: { minX: number; maxX: number; minY: number; maxY: number } | null;
        historyRecorded: boolean;
      }
    | {
        kind: 'rotate';
        centerMm: Point2D;
        startAngleDeg: number;
        snapshots: { id: string; origX: number; origY: number; origRotDeg: number }[];
        historyRecorded: boolean;
      }
    | {
        kind: 'marquee';
        startMm: Point2D;
        additive: boolean;
        baseIds: string[];
      }
  >({ kind: 'none' });

  const fitBedToView = useCallback(() => {
    const isCompact = size.width < 768;
    const rotated = Boolean(autoRotatePortrait);
    const virtualWidth = rotated ? size.height : size.width;
    const virtualHeight = rotated ? size.width : size.height;

    if (rotated) {
      // Virtual X maps top-to-bottom on screen;
      // Virtual Y maps right-to-left on screen (inside right X-ruler).
      const padScreenTop = 16;
      const padScreenBottom = 18;
      const padSide = 16;
      const availW = Math.max(80, virtualWidth - RULER_SIZE - padScreenTop - padScreenBottom);
      const availH = Math.max(80, virtualHeight - RULER_SIZE - padSide);
      const scale = Math.min(availW / settings.bedWidth, availH / settings.bedHeight);
      const clampedScale = Math.max(MIN_ZOOM_SCALE, Math.min(4, scale));
      const bedPxW = settings.bedWidth * clampedScale;
      const bedPxH = settings.bedHeight * clampedScale;
      const panX = RULER_SIZE + padScreenTop + (availW - bedPxW) * 0.5;
      const panY = RULER_SIZE + padSide * 0.5 + (availH - bedPxH) * 0.5 + bedPxH;
      setView({ scale: clampedScale, panX, panY });
      return;
    }

    const padX = isCompact ? 16 : 36;
    const padTop = isCompact ? 8 : 24;
    const padBottom = isCompact ? 8 : 24;
    const availW = Math.max(80, virtualWidth - RULER_SIZE - padX);
    const availH = Math.max(80, virtualHeight - RULER_SIZE - padTop - padBottom);
    const scale = Math.min(availW / settings.bedWidth, availH / settings.bedHeight);
    const clampedScale = Math.max(MIN_ZOOM_SCALE, Math.min(4, scale));
    const bedPxW = settings.bedWidth * clampedScale;
    const bedPxH = settings.bedHeight * clampedScale;
    const panX = RULER_SIZE + (virtualWidth - RULER_SIZE - bedPxW) * 0.5;
    const panY = RULER_SIZE + padTop + (availH - bedPxH) * 0.5 + bedPxH;
    setView({ scale: clampedScale, panX, panY });
  }, [size.width, size.height, settings.bedWidth, settings.bedHeight, autoRotatePortrait]);

  const handleFitBedClick = useCallback(() => {
    hasUserAdjustedViewRef.current = false;
    fitBedToView();
  }, [fitBedToView]);

  useEffect(() => {
    hasUserAdjustedViewRef.current = false;
    fitBedToView();
  }, [autoRotatePortrait, fitBedToView]);

  // Measure container size synchronously before paint and observe resizes
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 50 && rect.height > 50) {
        const nextW = Math.floor(rect.width);
        const nextH = Math.floor(rect.height);
        setSize((prev) => (prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }));
        setHasMeasuredSize(true);
      }
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Auto-fit once the real container size is measured, and keep fitted on resize/bed change
  // until the user manually pans or zooms.
  useLayoutEffect(() => {
    if (hasMeasuredSize && !hasUserAdjustedViewRef.current) {
      fitBedToView();
    }
  }, [hasMeasuredSize, fitBedToView]);

  const lastFitBedTriggerRef = useRef(fitBedTrigger);
  useLayoutEffect(() => {
    if (fitBedTrigger !== lastFitBedTriggerRef.current) {
      lastFitBedTriggerRef.current = fitBedTrigger;
      hasUserAdjustedViewRef.current = false;
      fitBedToView();
    }
  }, [fitBedTrigger, fitBedToView]);

  // Keyboard shortcuts (Space pan, V select, C corner, H pan, F fit, Arrow nudge)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'SUMMARY', 'A'].includes(target.tagName))
      ) {
        return;
      }
      if (e.code === 'Space') {
        setSpacePressed(true);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'v' || e.key === 'V')) {
        onChangeTool('select');
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'c' || e.key === 'C')) {
        onChangeTool('corner');
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'h' || e.key === 'H')) {
        onChangeTool('pan');
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        handleFitBedClick();
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'g' || e.key === 'G')) {
        onToggleSnap?.();
      } else if (
        selectedPartIds.length > 0 &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)
      ) {
        const selParts = parts.filter((p) => selectedSet.has(p.id));
        if (selParts.length === 0) return;
        e.preventDefault();
        const baseStep = settings.snapEnabled && settings.gridSnapMm > 0 ? settings.gridSnapMm : 1;
        const step = e.shiftKey ? baseStep * 10 : baseStep;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowDown' ? -step : e.key === 'ArrowUp' ? step : 0;
        onBeginDragHistory();
        const updates: Record<string, Partial<PartContour['transform']>> = {};
        for (const p of selParts) {
          updates[p.id] = { x: p.transform.x + dx, y: p.transform.y + dy };
        }
        onBatchUpdatePartTransforms(updates);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    onChangeTool,
    onToggleSnap,
    handleFitBedClick,
    selectedPartIds.length,
    selectedSet,
    parts,
    settings.snapEnabled,
    settings.gridSnapMm,
    onBeginDragHistory,
    onBatchUpdatePartTransforms,
  ]);

  const mmToScreen = useCallback(
    (p: Point2D): Point2D => ({
      x: view.panX + p.x * view.scale,
      y: view.panY - p.y * view.scale,
    }),
    [view],
  );

  const screenToMm = useCallback(
    (sx: number, sy: number): Point2D => ({
      x: (sx - view.panX) / view.scale,
      y: (view.panY - sy) / view.scale,
    }),
    [view],
  );

  const toViewPoint = useCallback(
    (x: number, y: number): Point2D =>
      rotatePortraitView ? { x: y, y: size.width - x } : { x, y },
    [rotatePortraitView, size.width],
  );

  const getSelectionRotateHandleScreen = useCallback((): Point2D | null => {
    if (!selectionBounds) return null;
    const topMid = mmToScreen({ x: selectionBounds.center.x, y: selectionBounds.maxY });
    return { x: topMid.x, y: topMid.y - 26 };
  }, [mmToScreen, selectionBounds]);

  // Main High-DPI Canvas Render Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // Keep large canvases affordable on high-DPI phones and external displays.
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.floor(size.width * dpr);
    const height = Math.floor(size.height * dpr);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Subtle drafting-table backdrop outside bed
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(0, 0, size.width, size.height);
    if (rotatePortraitView) {
      ctx.translate(size.width, 0);
      ctx.rotate(Math.PI / 2);
    }

    // 2. Machine Bed Sheet (crisp white paper surface)
    const bedBL = mmToScreen({ x: 0, y: 0 });
    const bedTR = mmToScreen({ x: settings.bedWidth, y: settings.bedHeight });
    const bedX = bedBL.x;
    const bedY = bedTR.y;
    const bedW = bedTR.x - bedBL.x;
    const bedH = bedBL.y - bedTR.y;

    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.06)';
    ctx.shadowBlur = 12;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(bedX, bedY, bedW, bedH);
    ctx.restore();

    // Grid clipped inside bed (tied to configured gridSnapMm interval)
    const { snapStep, minor, major, showSnapDots } = computeGridDisplayStep(
      view.scale,
      settings.gridSnapMm,
    );
    ctx.save();
    ctx.beginPath();
    ctx.rect(bedX, bedY, bedW, bedH);
    ctx.clip();

    const visMinX = Math.max(0, Math.floor(screenToMm(RULER_SIZE, 0).x / minor) * minor);
    const visMaxX = Math.min(settings.bedWidth, Math.ceil(screenToMm(viewWidth, 0).x / minor) * minor);
    const visMinY = Math.max(0, Math.floor(screenToMm(0, viewHeight).y / minor) * minor);
    const visMaxY = Math.min(settings.bedHeight, Math.ceil(screenToMm(0, RULER_SIZE).y / minor) * minor);

    // Minor grid lines
    ctx.strokeStyle = settings.snapEnabled ? '#e8eef5' : '#f1f5f9';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = visMinX; x <= visMaxX + 1e-6; x += minor) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      ctx.moveTo(sx, bedY);
      ctx.lineTo(sx, bedY + bedH);
    }
    for (let y = visMinY; y <= visMaxY + 1e-6; y += minor) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      ctx.moveTo(bedX, sy);
      ctx.lineTo(bedX + bedW, sy);
    }
    ctx.stroke();

    // Major grid lines
    const visMajMinX = Math.max(0, Math.floor(screenToMm(RULER_SIZE, 0).x / major) * major);
    const visMajMaxX = Math.min(settings.bedWidth, Math.ceil(screenToMm(viewWidth, 0).x / major) * major);
    const visMajMinY = Math.max(0, Math.floor(screenToMm(0, viewHeight).y / major) * major);
    const visMajMaxY = Math.min(settings.bedHeight, Math.ceil(screenToMm(0, RULER_SIZE).y / major) * major);
    ctx.strokeStyle = settings.snapEnabled ? '#cbd5e1' : '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = visMajMinX; x <= visMajMaxX + 1e-6; x += major) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      ctx.moveTo(sx, bedY);
      ctx.lineTo(sx, bedY + bedH);
    }
    for (let y = visMajMinY; y <= visMajMaxY + 1e-6; y += major) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      ctx.moveTo(bedX, sy);
      ctx.lineTo(bedX + bedW, sy);
    }
    ctx.stroke();

    // Crisp snap-grid intersection dots when snap is active and spacing >= 12 px
    if (settings.snapEnabled && showSnapDots) {
      const dotMinX = Math.max(0, Math.floor(screenToMm(RULER_SIZE, 0).x / snapStep) * snapStep);
      const dotMaxX = Math.min(settings.bedWidth, Math.ceil(screenToMm(viewWidth, 0).x / snapStep) * snapStep);
      const dotMinY = Math.max(0, Math.floor(screenToMm(0, viewHeight).y / snapStep) * snapStep);
      const dotMaxY = Math.min(settings.bedHeight, Math.ceil(screenToMm(0, RULER_SIZE).y / snapStep) * snapStep);
      ctx.fillStyle = 'rgba(100, 116, 139, 0.45)';
      for (let x = dotMinX; x <= dotMaxX + 1e-6; x += snapStep) {
        const sx = Math.round(view.panX + x * view.scale);
        for (let y = dotMinY; y <= dotMaxY + 1e-6; y += snapStep) {
          const sy = Math.round(view.panY - y * view.scale);
          ctx.fillRect(sx - 1, sy - 1, 2, 2);
        }
      }
    }
    ctx.restore();

    // Bed border
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.25;
    ctx.strokeRect(bedX, bedY, bedW, bedH);

    // Subtle vertical guillotine cut line highlighting reusable Styrodur remnant (left or right side)
    if (parts.length > 0) {
      const rem = computeRemnantMetrics(parts, settings);
      if (rem.remnantWidthMm >= 40 || !rem.meetsMinWidth) {
        const cutSx = mmToScreen({ x: rem.cutLineX, y: 0 }).x;
        const zoneStartX = rem.remnantSide === 'left' ? bedX : cutSx;
        const zoneEndX = rem.remnantSide === 'left' ? cutSx : bedX + bedW;
        const remPxW = Math.max(0, zoneEndX - zoneStartX);
        const meetsMin = rem.meetsMinWidth;
        ctx.save();
        ctx.fillStyle = meetsMin
          ? 'rgba(16, 185, 129, 0.045)'
          : 'rgba(217, 119, 6, 0.05)';
        ctx.fillRect(zoneStartX, bedY, remPxW, bedH);
        ctx.setLineDash(settings.includeRemnantCut ? [7, 4] : [5, 5]);
        ctx.strokeStyle = meetsMin
          ? 'rgba(5, 150, 105, 0.6)'
          : 'rgba(217, 119, 6, 0.72)';
        ctx.lineWidth = settings.includeRemnantCut ? 1.4 : 1.1;
        ctx.beginPath();
        ctx.moveTo(cutSx, bedY);
        ctx.lineTo(cutSx, bedY + bedH);
        ctx.stroke();
        ctx.setLineDash([]);
        const remLabel = meetsMin
          ? `Remnant ${rem.remnantWidthMm} × ${rem.remnantHeightMm} mm`
          : `Remnant ${rem.remnantWidthMm} mm (< ${settings.minRemnantWidthMm} min)`;
        ctx.font = '500 10px "IBM Plex Mono", monospace';
        const remTextW = ctx.measureText(remLabel).width;
        const canDrawRemLabel = rotatePortraitView
          ? remPxW >= 24 && bedH >= remTextW + 12
          : remPxW >= 110;
        if (canDrawRemLabel) {
          ctx.fillStyle = meetsMin
            ? 'rgba(4, 120, 87, 0.82)'
            : 'rgba(180, 83, 9, 0.88)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          const rx = zoneStartX + remPxW * 0.5;
          const ry = bedY + bedH * 0.5;
          if (rotatePortraitView) {
            ctx.save();
            ctx.translate(rx, ry);
            ctx.rotate(-Math.PI / 2);
            ctx.fillText(remLabel, 0, 0);
            ctx.restore();
          } else {
            ctx.fillText(remLabel, rx, ry);
          }
        }
        ctx.restore();
      }
    }

    const { outOfBounds: oobSet, overlap: overlapSet, crossings: crossingSegSet, reports: reportByPart } = drawingIndexes;

    // 3. Original unoptimized ghost outlines
    if (layers.ghostOriginal) {
      for (const part of parts) {
        const moved =
          dist(part.transform, part.originalTransform) > 1.5 ||
          Math.abs(part.transform.rotationDeg - part.originalTransform.rotationDeg) > 0.5;
        if (!moved) continue;
        const origPts = getOriginalWorldPoints(part).map(mmToScreen);
        const origHoles = getOriginalWorldHoles(part).map((h) => h.map(mmToScreen));
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        origPts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        for (const hole of origHoles) {
          hole.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
          ctx.closePath();
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // 4. Parts geometry (with hollow inner holes via evenodd fill)
    if (layers.parts) {
      for (const part of sortedParts) {
        const { points: wPts, holes } = partGeometry.get(part)!;
        const sPts = wPts.map(mmToScreen);
        const sHoles = holes.map((h) => h.map(mmToScreen));
        const isSelected = selectedSet.has(part.id) || Boolean(marqueePreviewSet?.has(part.id));
        const hasError = oobSet.has(part.id) || overlapSet.has(part.id);

        ctx.save();
        ctx.beginPath();
        sPts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.closePath();
        for (const hole of sHoles) {
          hole.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
          ctx.closePath();
        }

        if (hasError && isSelected) {
          ctx.fillStyle = 'rgba(29, 78, 216, 0.16)';
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 3;
          ctx.setLineDash([5, 3]);
        } else if (hasError) {
          ctx.fillStyle = 'rgba(220, 38, 38, 0.08)';
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 1.5;
        } else if (isSelected) {
          ctx.fillStyle = 'rgba(29, 78, 216, 0.1)';
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 2;
        } else {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.05)';
          ctx.strokeStyle = '#334155';
          ctx.lineWidth = 1.3;
        }
        ctx.fill('evenodd');
        ctx.stroke();
        if (hasError && isSelected) {
          ctx.setLineDash([]);
          ctx.strokeStyle = 'rgba(220, 38, 38, 0.85)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.restore();

        // Extra focus ring or badge for selected overlapping parts
        if (hasError && isSelected) {
          const center = sPts.reduce(
            (acc, p) => ({ x: acc.x + p.x / sPts.length, y: acc.y + p.y / sPts.length }),
            { x: 0, y: 0 },
          );
          ctx.save();
          ctx.fillStyle = '#1d4ed8';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(center.x, center.y, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 5. Continuous toolpath (bridges, lead-in, return, perimeters)
    if (layers.bridges && toolpath.segments.length > 0) {
      toolpath.segments.forEach((seg, segIdx) => {
        const isCrossing = crossingSegSet.has(segIdx);
        const isTravel = seg.kind === 'bridge' || seg.kind === 'lead_in' || seg.kind === 'return';
        const sPts = seg.points.map(mmToScreen);
        if (sPts.length < 2) return;

        ctx.save();
        ctx.beginPath();
        sPts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));

        if (isCrossing) {
          ctx.strokeStyle = '#dc2626';
          ctx.lineWidth = 2.1;
          ctx.setLineDash([6, 4]);
        } else if (seg.detoured) {
          ctx.strokeStyle = seg.kind === 'return' ? '#64748b' : '#d97706';
          ctx.lineWidth = 1.85;
          ctx.setLineDash([5, 3]);
        } else if (seg.kind === 'lead_in' || seg.kind === 'return') {
          ctx.strokeStyle = seg.kind === 'lead_in' ? '#ea580c' : '#64748b';
          ctx.lineWidth = 1.6;
          ctx.setLineDash([5, 4]);
        } else if (seg.kind === 'slit') {
          ctx.strokeStyle = '#b45309';
          ctx.lineWidth = 1.45;
          ctx.setLineDash([3, 3]);
        } else if (seg.kind === 'loop') {
          ctx.strokeStyle = '#0d9488';
          ctx.lineWidth = 1.55;
        } else if (seg.kind === 'remnant_cut') {
          ctx.strokeStyle = '#059669';
          ctx.lineWidth = 2.0;
          ctx.setLineDash([8, 4]);
        } else if (seg.kind === 'bridge') {
          ctx.strokeStyle = '#ea580c';
          ctx.lineWidth = 1.9;
        } else {
          // Perimeter cut trace overlay
          ctx.strokeStyle = 'rgba(29, 78, 216, 0.52)';
          ctx.lineWidth = 1.4;
        }
        ctx.stroke();
        ctx.restore();

        // Subtle bend dots on obstacle-avoiding detours
        if (seg.detoured && sPts.length > 2) {
          ctx.save();
          ctx.fillStyle = seg.kind === 'return' ? '#64748b' : '#d97706';
          for (let i = 1; i < sPts.length - 1; i++) {
            ctx.beginPath();
            ctx.arc(sPts[i].x, sPts[i].y, 2.3, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
        }

        // Direction arrowhead placed on the longest actual sub-segment of travels, remnant cuts, and perimeter contours
        if (layers.directionArrows && sPts.length >= 2) {
          if (isTravel || seg.kind === 'remnant_cut') {
            let bestA = sPts[0];
            let bestB = sPts[1];
            let bestLen = Math.hypot(bestB.x - bestA.x, bestB.y - bestA.y);
            for (let i = 1; i + 1 < sPts.length; i++) {
              const pA = sPts[i];
              const pB = sPts[i + 1];
              const len = Math.hypot(pB.x - pA.x, pB.y - pA.y);
              if (len > bestLen) {
                bestLen = len;
                bestA = pA;
                bestB = pB;
              }
            }
            if (bestLen > 24) {
              const mid = { x: (bestA.x + bestB.x) * 0.5, y: (bestA.y + bestB.y) * 0.5 };
              drawArrowHead(
                ctx,
                bestA,
                mid,
                7,
                isCrossing
                  ? '#dc2626'
                  : seg.kind === 'remnant_cut'
                    ? '#059669'
                    : seg.detoured
                      ? seg.kind === 'return'
                        ? '#64748b'
                        : '#d97706'
                      : seg.kind === 'return'
                        ? '#64748b'
                        : '#ea580c',
              );
            }
          } else if (seg.kind === 'perimeter' && sPts.length >= 3) {
            // Draw a subtle CW/CCW direction chevron along the closing approach edge
            const endA = sPts[sPts.length - 2];
            const endB = sPts[sPts.length - 1];
            const segLen = Math.hypot(endB.x - endA.x, endB.y - endA.y);
            if (segLen > 18) {
              const tPos = { x: endA.x + (endB.x - endA.x) * 0.55, y: endA.y + (endB.y - endA.y) * 0.55 };
              drawArrowHead(ctx, endA, tPos, 5.5, 'rgba(29, 78, 216, 0.78)');
            }
          }
        }
      });

      // Start origin anchor mark
      const sp = mmToScreen(toolpath.startPoint);
      ctx.save();
      ctx.fillStyle = '#ea580c';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.font = '600 9px "IBM Plex Mono", monospace';
      ctx.fillStyle = '#c2410c';
      if (rotatePortraitView) {
        const alignRight = sp.y < bedY + bedH * 0.5;
        ctx.save();
        ctx.translate(sp.x - 6, sp.y);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = alignRight ? 'right' : 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('START', alignRight ? -6 : 6, 0);
        ctx.restore();
      } else {
        ctx.textAlign = sp.x > bedX + bedW * 0.5 ? 'right' : 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('START', sp.x + (sp.x > bedX + bedW * 0.5 ? -8 : 8), sp.y - 4);
      }
      ctx.restore();
    }

    // 6. Sharp corner markers & active entry/exit vertices
    if (layers.corners) {
      for (const part of parts) {
        const { points: wPts, corners: candidates } = partGeometry.get(part)!;
        const report = reportByPart.get(part.id);

        // Draw subtle candidate corner dots when Corner tool is active or part is selected
        if (activeTool === 'corner' || selectedSet.has(part.id)) {
          const candidateIndices = new Set(candidates.map((corner) => corner.index));
          if (activeTool === 'corner') {
            for (let index = 0; index < wPts.length; index++) {
              if (candidateIndices.has(index)) continue;
              const sp = mmToScreen(wPts[index]);
              ctx.save();
              ctx.fillStyle = 'rgba(100, 116, 139, 0.3)';
              ctx.beginPath();
              ctx.arc(sp.x, sp.y, 1.8, 0, Math.PI * 2);
              ctx.fill();
              ctx.restore();
            }
          }
          for (const c of candidates) {
            const sp = mmToScreen(wPts[c.index]);
            const isHovered =
              hoverCorner?.partId === part.id && hoverCorner.cornerIndex === c.index;
            ctx.save();
            ctx.fillStyle = c.isSharp ? 'rgba(5, 150, 105, 0.25)' : 'rgba(217, 119, 6, 0.25)';
            ctx.strokeStyle = c.isSharp ? '#059669' : '#d97706';
            ctx.lineWidth = isHovered ? 2.2 : 1.2;
            const r = isHovered ? 6 : 3.5;
            ctx.beginPath();
            if (c.isSharp) {
              ctx.moveTo(sp.x, sp.y - r);
              ctx.lineTo(sp.x + r, sp.y);
              ctx.lineTo(sp.x, sp.y + r);
              ctx.lineTo(sp.x - r, sp.y);
              ctx.closePath();
            } else {
              ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
            }
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        if (routeEdit) {
          ctx.save();
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = '#ea580c';
          ctx.lineWidth = 1.8;
          ctx.fillStyle = '#ea580c';
          ctx.font = '600 10px "IBM Plex Mono", monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          routeEdit.waypoints.forEach((waypoint, index) => {
            const sp = mmToScreen(waypoint);
            ctx.beginPath();
            ctx.arc(sp.x, sp.y, 6, 0, Math.PI * 2);
            ctx.fill();
            ctx.setLineDash([]);
            ctx.fillStyle = '#ffffff';
            if (rotatePortraitView) {
              ctx.save();
              ctx.translate(sp.x, sp.y);
              ctx.rotate(-Math.PI / 2);
              ctx.fillText(String(index + 1), 0, 0.5);
              ctx.restore();
            } else {
              ctx.fillText(String(index + 1), sp.x, sp.y);
            }
            ctx.fillStyle = '#ea580c';
            ctx.setLineDash([4, 3]);
          });
          ctx.restore();
        }

        // Draw active entry corner marker prominently
        if (report) {
          const entrySp = mmToScreen(wPts[report.entryCornerIndex]);
          const isPinned =
            report.entryStatus === 'pinned_sharp' || report.entryStatus === 'pinned_smooth';
          const isSmooth =
            report.entryStatus === 'fallback_smooth' || report.entryStatus === 'pinned_smooth';
          ctx.save();
          ctx.fillStyle = isSmooth ? '#d97706' : '#059669';
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.6;
          const r = isPinned ? 5.5 : 4.2;
          ctx.beginPath();
          if (isSmooth) {
            ctx.arc(entrySp.x, entrySp.y, r, 0, Math.PI * 2);
          } else {
            ctx.moveTo(entrySp.x, entrySp.y - r);
            ctx.lineTo(entrySp.x + r, entrySp.y);
            ctx.lineTo(entrySp.x, entrySp.y + r);
            ctx.lineTo(entrySp.x - r, entrySp.y);
            ctx.closePath();
          }
          ctx.fill();
          ctx.stroke();
          if (isPinned) {
            ctx.strokeStyle = '#0f172a';
            ctx.lineWidth = 1.2;
            ctx.beginPath();
            ctx.arc(entrySp.x, entrySp.y, r + 3.2, 0, Math.PI * 2);
            ctx.stroke();
          }
          ctx.restore();

        }
      }
    }

    // 6.5. Center of Gravity (CoG) reticles + breakout plumb reference
    if (layers.centerOfGravity) {
      for (const part of parts) {
        const report = reportByPart.get(part.id);
        const cog = report?.centerOfGravity ?? getPartCenterOfGravity(part);
        const sp = mmToScreen(cog);
        const isSel = selectedSet.has(part.id);

        ctx.save();
        // For selected part, show breakout finish plumb drop & horizontal lever arm
        if (isSel && report) {
          const finishSp = mmToScreen(report.entryPoint);
          const plumbSp = mmToScreen({ x: report.entryPoint.x, y: cog.y });
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = 'rgba(124, 58, 237, 0.5)';
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(finishSp.x, finishSp.y);
          ctx.lineTo(plumbSp.x, plumbSp.y);
          ctx.lineTo(sp.x, sp.y);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Standard CAD CoG symbol: alternating filled quadrants + extended crosshair
        const r = isSel ? 6.5 : 5;
        const tick = r + 3.5;

        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.6;
        ctx.beginPath();
        ctx.moveTo(sp.x - tick, sp.y);
        ctx.lineTo(sp.x + tick, sp.y);
        ctx.moveTo(sp.x, sp.y - tick);
        ctx.lineTo(sp.x, sp.y + tick);
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#7c3aed';
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.arc(sp.x, sp.y, r, -Math.PI * 0.5, 0);
        ctx.closePath();
        ctx.moveTo(sp.x, sp.y);
        ctx.arc(sp.x, sp.y, r, Math.PI * 0.5, Math.PI);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = '#5b21b6';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        ctx.moveTo(sp.x - tick, sp.y);
        ctx.lineTo(sp.x + tick, sp.y);
        ctx.moveTo(sp.x, sp.y - tick);
        ctx.lineTo(sp.x, sp.y + tick);
        ctx.stroke();

        if (isSel) {
          ctx.save();
          ctx.font = '600 9px "IBM Plex Mono", monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          if (rotatePortraitView) {
            ctx.translate(sp.x + 2, sp.y - r - 3);
            ctx.rotate(-Math.PI / 2);
            ctx.fillStyle = '#ffffff';
            ctx.fillText('CoG', 1, 1);
            ctx.fillStyle = '#5b21b6';
            ctx.fillText('CoG', 0, 0);
          } else {
            ctx.fillStyle = '#ffffff';
            ctx.fillText('CoG', sp.x + r + 4, sp.y + 3);
            ctx.fillStyle = '#5b21b6';
            ctx.fillText('CoG', sp.x + r + 3, sp.y + 2);
          }
          ctx.restore();
        }
        ctx.restore();
      }
    }

    // 7. Sequence index labels on parts
    if (layers.labels) {
      for (const part of sortedParts) {
        const sp = mmToScreen({ x: part.transform.x, y: part.transform.y });
        ctx.save();
        if (rotatePortraitView) {
          ctx.translate(sp.x, sp.y);
          ctx.rotate(-Math.PI / 2);
        }
        const cx = rotatePortraitView ? 0 : sp.x;
        const cy = rotatePortraitView ? 0 : sp.y;
        ctx.font = '600 11px "IBM Plex Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const label = `${part.order + 1}`;
        const metrics = ctx.measureText(label);
        const bw = Math.max(18, metrics.width + 10);
        const bh = 18;
        ctx.fillStyle = selectedSet.has(part.id) ? '#1d4ed8' : 'rgba(255,255,255,0.9)';
        ctx.strokeStyle = selectedSet.has(part.id) ? '#1d4ed8' : '#cbd5e1';
        ctx.lineWidth = 1;
        ctx.beginPath();
        addRoundedRectPath(ctx, cx - bw * 0.5, cy - bh * 0.5, bw, bh, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = selectedSet.has(part.id) ? '#ffffff' : '#0f172a';
        ctx.fillText(label, cx, cy + 0.5);
        ctx.restore();
      }
    }

    // 8. Selected part / assembly bounding box & rotation handle
    if (selectionBounds && (activeTool === 'select' || selectedParts.length >= 2)) {
      const tl = mmToScreen({ x: selectionBounds.minX, y: selectionBounds.maxY });
      const br = mmToScreen({ x: selectionBounds.maxX, y: selectionBounds.minY });

      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle =
        selectedParts.length >= 2 ? 'rgba(29, 78, 216, 0.7)' : 'rgba(29, 78, 216, 0.55)';
      ctx.lineWidth = selectedParts.length >= 2 ? 1.3 : 1;
      ctx.strokeRect(tl.x - 4, tl.y - 4, br.x - tl.x + 8, br.y - tl.y + 8);
      ctx.setLineDash([]);

      if (selectedParts.length >= 2 && commonGroup.groupName) {
        ctx.font = '600 10px "IBM Plex Mono", monospace';
        ctx.fillStyle = '#1d4ed8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText(commonGroup.groupName, tl.x - 2, tl.y - 7);
      }

      if (activeTool === 'select') {
        const handle = getSelectionRotateHandleScreen();
        if (handle) {
          const topMid = { x: (tl.x + br.x) * 0.5, y: tl.y };
          // Rotation stem & knob
          ctx.beginPath();
          ctx.moveTo(topMid.x, topMid.y - 4);
          ctx.lineTo(handle.x, handle.y);
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 1.25;
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(handle.x, handle.y, 5.5, 0, Math.PI * 2);
          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = '#1d4ed8';
          ctx.lineWidth = 2;
          ctx.fill();
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 8.2. Active snap-to-grid alignment guides during drag
    if (activeSnapGuide && settings.snapEnabled && (activeSnapGuide.x || activeSnapGuide.y)) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(bedX, bedY, bedW, bedH);
      ctx.clip();
      ctx.strokeStyle = 'rgba(2, 132, 199, 0.78)';
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 3]);
      if (activeSnapGuide.x) {
        const sx = Math.round(view.panX + activeSnapGuide.x.coordMm * view.scale) + 0.5;
        ctx.beginPath();
        ctx.moveTo(sx, bedY);
        ctx.lineTo(sx, bedY + bedH);
        ctx.stroke();
      }
      if (activeSnapGuide.y) {
        const sy = Math.round(view.panY - activeSnapGuide.y.coordMm * view.scale) + 0.5;
        ctx.beginPath();
        ctx.moveTo(bedX, sy);
        ctx.lineTo(bedX + bedW, sy);
        ctx.stroke();
      }
      if (activeSnapGuide.x && activeSnapGuide.y) {
        const ix = Math.round(view.panX + activeSnapGuide.x.coordMm * view.scale) + 0.5;
        const iy = Math.round(view.panY - activeSnapGuide.y.coordMm * view.scale) + 0.5;
        ctx.setLineDash([]);
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#0284c7';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(ix, iy, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // 8.5. Active marquee selection box & long-press ring
    if (marqueeBox) {
      const a = mmToScreen(marqueeBox.startMm);
      const b = mmToScreen(marqueeBox.currentMm);
      const mx = Math.min(a.x, b.x);
      const my = Math.min(a.y, b.y);
      const mw = Math.abs(b.x - a.x);
      const mh = Math.abs(b.y - a.y);
      ctx.save();
      ctx.fillStyle = 'rgba(29, 78, 216, 0.08)';
      ctx.strokeStyle = '#1d4ed8';
      ctx.lineWidth = 1.3;
      ctx.setLineDash([4, 3]);
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeRect(mx, my, mw, mh);
      ctx.restore();
    }

    if (longPressPulse) {
      ctx.save();
      ctx.strokeStyle = '#1d4ed8';
      ctx.fillStyle = 'rgba(29, 78, 216, 0.14)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(longPressPulse.x, longPressPulse.y, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 9. Animated Hot-Wire Cut Simulation Overlay
    if ((isSimulating || simulationDistMm > 0.1) && toolpath.polyline.length >= 2) {
      const clamped = Math.min(simulationDistMm, toolpath.totalLengthMm);
      const sample = samplePointAtDistance(toolpath.polyline, toolpath.cumulativeDist, clamped);

      // Already traversed path highlighted crisply in thermal orange
      ctx.save();
      ctx.strokeStyle = '#ea580c';
      ctx.lineWidth = 2.8;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      const first = mmToScreen(toolpath.polyline[0]);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i <= sample.vertexIndex && i < toolpath.polyline.length; i++) {
        const pt = mmToScreen(toolpath.polyline[i]);
        ctx.lineTo(pt.x, pt.y);
      }
      const tipScreen = mmToScreen(sample.point);
      ctx.lineTo(tipScreen.x, tipScreen.y);
      ctx.stroke();

      // Hot-wire cursor glow ring
      ctx.fillStyle = 'rgba(234, 88, 12, 0.22)';
      ctx.beginPath();
      ctx.arc(tipScreen.x, tipScreen.y, 12, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#ea580c';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(tipScreen.x, tipScreen.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 10. Hovered corner tooltip in Pick Corner mode
    if (hoverCorner && activeTool === 'corner') {
      const text = hoverCorner.isSharp
        ? `Sharp corner · ${hoverCorner.turnAngleDeg.toFixed(0)}° turn`
        : 'Outline vertex · smooth';
      ctx.save();
      ctx.font = '500 11px "IBM Plex Sans", sans-serif';
      const tw = ctx.measureText(text).width + 14;
      if (rotatePortraitView) {
        const anchorX = Math.max(RULER_SIZE + 30, hoverCorner.screenPt.x - 28);
        const anchorY = Math.min(viewHeight - 10, Math.max(RULER_SIZE + tw + 8, hoverCorner.screenPt.y));
        ctx.translate(anchorX, anchorY);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = '#0f172a';
        ctx.beginPath();
        addRoundedRectPath(ctx, 0, 0, tw, 22, 4);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, 7, 11);
      } else {
        const tx = Math.min(viewWidth - tw - 8, hoverCorner.screenPt.x + 12);
        const ty = Math.max(RULER_SIZE + 8, hoverCorner.screenPt.y - 26);
        ctx.fillStyle = '#0f172a';
        ctx.beginPath();
        addRoundedRectPath(ctx, tx, ty, tw, 22, 4);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, tx + 7, ty + 11);
      }
      ctx.restore();
    }

    // 11. Precision millimeter rulers (top X axis & left Y axis)
    ctx.save();
    // Ruler strips background
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, viewWidth, RULER_SIZE);
    ctx.fillRect(0, 0, RULER_SIZE, viewHeight);

    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, RULER_SIZE - 0.5);
    ctx.lineTo(viewWidth, RULER_SIZE - 0.5);
    ctx.moveTo(RULER_SIZE - 0.5, 0);
    ctx.lineTo(RULER_SIZE - 0.5, viewHeight);
    ctx.stroke();

    ctx.font = '400 10px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#64748b';
    ctx.strokeStyle = '#94a3b8';

    // X ticks
    const minWorldX = Math.floor(screenToMm(RULER_SIZE, 0).x / major) * major;
    const maxWorldX = Math.ceil(screenToMm(viewWidth, 0).x / major) * major;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let x = minWorldX; x <= maxWorldX; x += major) {
      const sx = Math.round(view.panX + x * view.scale) + 0.5;
      if (sx < RULER_SIZE || sx > viewWidth) continue;
      ctx.beginPath();
      ctx.moveTo(sx, RULER_SIZE - 8);
      ctx.lineTo(sx, RULER_SIZE);
      ctx.stroke();
      ctx.fillText(String(x), sx + 3, 4);
    }

    // Y ticks
    const minWorldY = Math.floor(screenToMm(0, viewHeight).y / major) * major;
    const maxWorldY = Math.ceil(screenToMm(0, RULER_SIZE).y / major) * major;
    for (let y = minWorldY; y <= maxWorldY; y += major) {
      const sy = Math.round(view.panY - y * view.scale) + 0.5;
      if (sy < RULER_SIZE || sy > viewHeight) continue;
      ctx.beginPath();
      ctx.moveTo(RULER_SIZE - 8, sy);
      ctx.lineTo(RULER_SIZE, sy);
      ctx.stroke();
      ctx.save();
      ctx.translate(4, sy - 3);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(String(y), 0, 0);
      ctx.restore();
    }

    // Active snap-guide tick highlights on rulers
    if (activeSnapGuide && settings.snapEnabled) {
      if (activeSnapGuide.x) {
        const sx = Math.round(view.panX + activeSnapGuide.x.coordMm * view.scale) + 0.5;
        if (sx >= RULER_SIZE && sx <= viewWidth) {
          ctx.strokeStyle = '#0284c7';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, RULER_SIZE);
          ctx.stroke();
        }
      }
      if (activeSnapGuide.y) {
        const sy = Math.round(view.panY - activeSnapGuide.y.coordMm * view.scale) + 0.5;
        if (sy >= RULER_SIZE && sy <= viewHeight) {
          ctx.strokeStyle = '#0284c7';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(0, sy);
          ctx.lineTo(RULER_SIZE, sy);
          ctx.stroke();
        }
      }
    }

    // Ruler corner square unit label
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, RULER_SIZE - 1, RULER_SIZE - 1);
    ctx.fillStyle = '#64748b';
    ctx.font = '500 9px "IBM Plex Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (rotatePortraitView) {
      ctx.save();
      ctx.translate(RULER_SIZE * 0.5, RULER_SIZE * 0.5);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText('mm', 0, 0);
      ctx.restore();
    } else {
      ctx.fillText('mm', RULER_SIZE * 0.5, RULER_SIZE * 0.5);
    }
    ctx.restore();
  }, [
    size,
    view,
    parts,
    selectedSet,
    selectedParts.length,
    selectionBounds,
    commonGroup.groupName,
    marqueeBox,
    marqueePreviewSet,
    longPressPulse,
    activeSnapGuide,
    settings,
    toolpath,
    validation,
    layers,
    activeTool,
    hoverCorner,
    routeEdit,
    simulationDistMm,
    isSimulating,
    mmToScreen,
    screenToMm,
    getSelectionRotateHandleScreen,
    rotatePortraitView,
    viewWidth,
    viewHeight,
    partGeometry,
    sortedParts,
    drawingIndexes,
  ]);

  const findNearestCornerHit = (sx: number, sy: number, hitRadius = 15) => {
    let best: {
      partId: string;
      cornerIndex: number;
      turnAngleDeg: number;
      isSharp: boolean;
      screenPt: Point2D;
      d: number;
    } | null = null;
    for (const part of parts) {
      const { points: wPts, cornerByIndex } = partGeometry.get(part)!;
      for (let cornerIndex = 0; cornerIndex < wPts.length; cornerIndex++) {
        const corner = cornerByIndex.get(cornerIndex);
        const sp = mmToScreen(wPts[cornerIndex]);
        const d = Math.hypot(sx - sp.x, sy - sp.y);
        if (d <= hitRadius && (!best || d < best.d)) {
          best = {
            partId: part.id,
            cornerIndex,
            turnAngleDeg: corner?.turnAngleDeg ?? 0,
            isSharp: corner?.isSharp ?? false,
            screenPt: sp,
            d,
          };
        }
      }
    }
    return best;
  };

  const hitTestTopPart = useCallback(
    (mm: Point2D): PartContour | null => {
      for (let i = sortedParts.length - 1; i >= 0; i--) {
        const part = sortedParts[i];
        if (isPointInPolygon(mm, partGeometry.get(part)!.points)) {
          return part;
        }
      }
      return null;
    },
    [partGeometry, sortedParts],
  );

  const computeSnapshotBounds = useCallback(
    (movingList: PartContour[]): { minX: number; maxX: number; minY: number; maxY: number } | null => {
      if (movingList.length === 0) return null;
      let minX = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const p of movingList) {
        const geo = partGeometry.get(p);
        if (!geo) continue;
        if (geo.bounds.minX < minX) minX = geo.bounds.minX;
        if (geo.bounds.maxX > maxX) maxX = geo.bounds.maxX;
        if (geo.bounds.minY < minY) minY = geo.bounds.minY;
        if (geo.bounds.maxY > maxY) maxY = geo.bounds.maxY;
      }
      return Number.isFinite(minX) ? { minX, maxX, minY, maxY } : null;
    },
    [partGeometry],
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const point = toViewPoint(e.clientX - rect.left, e.clientY - rect.top);
    const sx = point.x;
    const sy = point.y;
    const mm = screenToMm(sx, sy);

    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: sx, y: sy });

    if (activePointersRef.current.size >= 2) {
      clearLongPress();
      setMarqueeBox(null);
      setActiveSnapGuide(null);
      const prevDrag = dragRef.current;
      if (prevDrag.kind === 'move') {
        const restore: Record<string, Partial<PartContour['transform']>> = {};
        for (const s of prevDrag.snapshots) restore[s.id] = { x: s.origX, y: s.origY };
        onBatchUpdatePartTransforms(restore);
      } else if (prevDrag.kind === 'rotate') {
        const restore: Record<string, Partial<PartContour['transform']>> = {};
        for (const s of prevDrag.snapshots) {
          restore[s.id] = { x: s.origX, y: s.origY, rotationDeg: s.origRotDeg };
        }
        onBatchUpdatePartTransforms(restore);
      }
      const [p1, p2] = Array.from(activePointersRef.current.values());
      dragRef.current = {
        kind: 'pinch',
        startDist: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
        startMid: { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 },
        startScale: view.scale,
        startPanX: view.panX,
        startPanY: view.panY,
      };
      return;
    }

    const isTouch = e.pointerType === 'touch';

    // Middle button or Space key -> always pan
    if (e.button === 1 || spacePressed) {
      clearLongPress();
      dragRef.current = {
        kind: 'pan',
        startX: sx,
        startY: sy,
        startPanX: view.panX,
        startPanY: view.panY,
      };
      return;
    }

    const isCtrlOrCmdPanClick =
      activeTool === 'pan' && e.button === 0 && !spacePressed && (e.ctrlKey || e.metaKey);
    const panHitPart = isCtrlOrCmdPanClick ? hitTestTopPart(mm) : null;

    if (activeTool === 'pan' && !panHitPart) {
      const hitPart = hitTestTopPart(mm);
      if (hitPart) {
        clearLongPress();
        longPressStateRef.current = {
          pointerId: e.pointerId,
          startScreenX: sx,
          startScreenY: sy,
          partId: hitPart.id,
          prevSelectedIds: [...selectedPartIds],
          triggered: false,
        };
        longPressTimerRef.current = window.setTimeout(() => {
          const lp = longPressStateRef.current;
          if (!lp || lp.pointerId !== e.pointerId) return;
          lp.triggered = true;
          dragRef.current = { kind: 'none' };
          onChangeTool('select');
          onSetMultiSelectMode(true);
          const groupIds = getTargetSelectionIds(parts, lp.partId);
          onSelectPartIds([...lp.prevSelectedIds, ...groupIds]);
          setLongPressPulse({ x: sx, y: sy });
          window.setTimeout(() => setLongPressPulse(null), 260);
        }, 420);
      }
      dragRef.current = {
        kind: 'pan',
        startX: sx,
        startY: sy,
        startPanX: view.panX,
        startPanY: view.panY,
      };
      return;
    }

    if (activeTool === 'route') {
      const routePoint =
        settings.snapEnabled && settings.gridSnapMm > 0
          ? snapPointToGrid(mm, settings.gridSnapMm)
          : mm;
      const added = routeEdit ? onAddRouteWaypoint(routePoint) : false;
      setRouteFeedback(
        added ? null : 'Choose an open point on the bed, at least 2 mm from part outlines.',
      );
      return;
    }

    if (activeTool === 'corner') {
      const hit = findNearestCornerHit(sx, sy, isTouch ? 28 : 15);
      if (hit) {
        onSelectPart(hit.partId);
        onPinCorner(hit.partId, hit.cornerIndex, false);
      }
      return;
    }

    // Select tool: check rotation knob first (for single part or selected assembly)
    if (selectionBounds && selectedParts.length > 0 && activeTool === 'select') {
      const handle = getSelectionRotateHandleScreen();
      if (handle && Math.hypot(sx - handle.x, sy - handle.y) <= (isTouch ? 24 : 11)) {
        clearLongPress();
        const startAng =
          (Math.atan2(mm.y - selectionBounds.center.y, mm.x - selectionBounds.center.x) * 180) /
          Math.PI;
        dragRef.current = {
          kind: 'rotate',
          centerMm: selectionBounds.center,
          startAngleDeg: startAng,
          snapshots: selectedParts.map((p) => ({
            id: p.id,
            origX: p.transform.x,
            origY: p.transform.y,
            origRotDeg: p.transform.rotationDeg,
          })),
          historyRecorded: false,
        };
        return;
      }
    }

    const hitPart = panHitPart ?? hitTestTopPart(mm);

    if (hitPart) {
      const isCtrlOrCmd = e.ctrlKey || e.metaKey;
      const isMulti = multiSelectMode || isCtrlOrCmd;
      const targetIds = getTargetSelectionIds(parts, hitPart.id);
      const wasSelected = selectedSet.has(hitPart.id);

      if (isMulti) {
        if (!wasSelected) {
          onToggleSelectPart(hitPart.id);
          // Part just added to selection -> allow dragging the newly expanded selection if moved
          const nextParts = parts.filter(
            (p) => selectedSet.has(p.id) || targetIds.includes(p.id),
          );
          dragRef.current = {
            kind: 'move',
            anchorId: hitPart.id,
            startMm: mm,
            startScreenX: sx,
            startScreenY: sy,
            hasMoved: false,
            snapshots: nextParts.map((p) => ({
              id: p.id,
              origX: p.transform.x,
              origY: p.transform.y,
            })),
            origBounds: computeSnapshotBounds(nextParts),
            historyRecorded: false,
          };
        } else {
          // Already selected: dragging moves all selected parts; stationary click toggles it off
          dragRef.current = {
            kind: 'move',
            anchorId: hitPart.id,
            startMm: mm,
            startScreenX: sx,
            startScreenY: sy,
            hasMoved: false,
            toggleOnClickPartId: hitPart.id,
            snapshots: selectedParts.map((p) => ({
              id: p.id,
              origX: p.transform.x,
              origY: p.transform.y,
            })),
            origBounds: computeSnapshotBounds(selectedParts),
            historyRecorded: false,
          };
        }
        return;
      }

      // Standard click/press on part in Move tool:
      // If part is already in a multi-selection/group, drag the whole group; otherwise select it/its group.
      const prevIds = [...selectedPartIds];
      let movingParts: PartContour[];
      if (wasSelected && selectedParts.length > 0) {
        movingParts = selectedParts;
      } else {
        onSelectPart(hitPart.id);
        const targetSet = new Set(targetIds);
        movingParts = parts.filter((p) => targetSet.has(p.id));
      }

      // Arm long-press so touch/stylus users can also hold a part to enter Multi-select mode
      clearLongPress();
      longPressStateRef.current = {
        pointerId: e.pointerId,
        startScreenX: sx,
        startScreenY: sy,
        partId: hitPart.id,
        prevSelectedIds: prevIds,
        triggered: false,
      };
      longPressTimerRef.current = window.setTimeout(() => {
        const lp = longPressStateRef.current;
        if (!lp || lp.pointerId !== e.pointerId) return;
        lp.triggered = true;
        if (dragRef.current.kind === 'move' && dragRef.current.historyRecorded) {
          const restore: Record<string, Partial<PartContour['transform']>> = {};
          for (const s of dragRef.current.snapshots) restore[s.id] = { x: s.origX, y: s.origY };
          onBatchUpdatePartTransforms(restore);
        }
        dragRef.current = { kind: 'none' };
        onSetMultiSelectMode(true);
        const merged = Array.from(
          new Set([...lp.prevSelectedIds, ...getTargetSelectionIds(parts, lp.partId)]),
        );
        onSelectPartIds(merged);
        setLongPressPulse({ x: sx, y: sy });
        window.setTimeout(() => setLongPressPulse(null), 260);
      }, 420);

      dragRef.current = {
        kind: 'move',
        anchorId: hitPart.id,
        startMm: mm,
        startScreenX: sx,
        startScreenY: sy,
        hasMoved: false,
        snapshots: movingParts.map((p) => ({
          id: p.id,
          origX: p.transform.x,
          origY: p.transform.y,
        })),
        origBounds: computeSnapshotBounds(movingParts),
        historyRecorded: false,
      };
    } else if (multiSelectMode || e.shiftKey) {
      // Empty canvas drag when Multi-select is active (or Shift held) -> Marquee selection box
      clearLongPress();
      dragRef.current = {
        kind: 'marquee',
        startMm: mm,
        additive: multiSelectMode || e.ctrlKey || e.metaKey,
        baseIds: [...selectedPartIds],
      };
      setMarqueeBox({
        startMm: mm,
        currentMm: mm,
        additive: multiSelectMode || e.ctrlKey || e.metaKey,
        baseIds: [...selectedPartIds],
      });
    } else {
      // Empty canvas drag when Multi-select is off -> clear selection only if tapped without panning, and pan
      clearLongPress();
      onSelectPart(null);
      dragRef.current = {
        kind: 'pan',
        startX: sx,
        startY: sy,
        startPanX: view.panX,
        startPanY: view.panY,
      };
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const point = toViewPoint(e.clientX - rect.left, e.clientY - rect.top);
    const sx = point.x;
    const sy = point.y;

    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, { x: sx, y: sy });
    }

    const lp = longPressStateRef.current;
    if (lp && lp.pointerId === e.pointerId && !lp.triggered) {
      if (Math.hypot(sx - lp.startScreenX, sy - lp.startScreenY) > 6) {
        clearLongPress();
      }
    }

    const d = dragRef.current;
    if (d.kind === 'pinch' && activePointersRef.current.size >= 2) {
      const [p1, p2] = Array.from(activePointersRef.current.values());
      const curDist = Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y));
      const curMid = { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 };
      const nextScale = Math.max(MIN_ZOOM_SCALE, Math.min(8, d.startScale * (curDist / d.startDist)));
      const worldX = (d.startMid.x - d.startPanX) / d.startScale;
      const worldY = (d.startPanY - d.startMid.y) / d.startScale;
      hasUserAdjustedViewRef.current = true;
      setView({
        scale: nextScale,
        panX: curMid.x - worldX * nextScale,
        panY: curMid.y + worldY * nextScale,
      });
      return;
    }

    const mm = screenToMm(sx, sy);
    if (e.pointerType !== 'touch') {
      setCursorMm(mm);
    }

    if (activeTool === 'corner' && e.pointerType !== 'touch') {
      const hit = findNearestCornerHit(sx, sy);
      setHoverCorner(hit);
    } else if (hoverCorner) {
      setHoverCorner(null);
    }

    if (d.kind === 'pan') {
      if (Math.hypot(sx - d.startX, sy - d.startY) > 2) {
        hasUserAdjustedViewRef.current = true;
      }
      setView((prev) => ({
        ...prev,
        panX: d.startPanX + (sx - d.startX),
        panY: d.startPanY + (sy - d.startY),
      }));
    } else if (d.kind === 'marquee') {
      setMarqueeBox({
        startMm: d.startMm,
        currentMm: mm,
        additive: d.additive,
        baseIds: d.baseIds,
      });
    } else if (d.kind === 'move') {
      if (!d.hasMoved && Math.hypot(sx - d.startScreenX, sy - d.startScreenY) > 4) {
        d.hasMoved = true;
      }
      if (!d.hasMoved) {
        return;
      }
      const anchorSnap = d.snapshots.find((s) => s.id === d.anchorId) ?? d.snapshots[0];
      if (!anchorSnap) return;
      let deltaX = mm.x - d.startMm.x;
      let deltaY = mm.y - d.startMm.y;
      if (settings.snapEnabled && settings.gridSnapMm > 0) {
        const baseAlign = settings.gridSnapAlign ?? 'center';
        const alignMode = e.altKey ? (baseAlign === 'edges' ? 'center' : 'edges') : baseAlign;
        const snapped = computeGridSnapMove({
          rawDeltaX: deltaX,
          rawDeltaY: deltaY,
          anchorOrig: { x: anchorSnap.origX, y: anchorSnap.origY },
          origBounds: d.origBounds,
          gridSnapMm: settings.gridSnapMm,
          alignMode,
        });
        deltaX = snapped.deltaX;
        deltaY = snapped.deltaY;
        setActiveSnapGuide({ x: snapped.guideX, y: snapped.guideY });
      } else {
        setActiveSnapGuide((prev) => (prev ? null : prev));
      }
      if (!d.historyRecorded && (Math.abs(deltaX) > 0.05 || Math.abs(deltaY) > 0.05)) {
        onBeginDragHistory();
        d.historyRecorded = true;
      }
      if (d.historyRecorded) {
        const updates: Record<string, Partial<PartContour['transform']>> = {};
        for (const s of d.snapshots) {
          updates[s.id] = { x: s.origX + deltaX, y: s.origY + deltaY };
        }
        onBatchUpdatePartTransforms(updates);
      }
    } else if (d.kind === 'rotate') {
      const curAng = (Math.atan2(mm.y - d.centerMm.y, mm.x - d.centerMm.x) * 180) / Math.PI;
      let deltaDeg = curAng - d.startAngleDeg;
      const rotSnapStep = e.shiftKey ? 15 : settings.snapEnabled ? 5 : 0;
      if (rotSnapStep > 0) {
        if (d.snapshots.length === 1) {
          const snappedRot =
            Math.round((d.snapshots[0].origRotDeg + deltaDeg) / rotSnapStep) * rotSnapStep;
          deltaDeg = snappedRot - d.snapshots[0].origRotDeg;
        } else {
          deltaDeg = Math.round(deltaDeg / rotSnapStep) * rotSnapStep;
        }
      }
      if (!d.historyRecorded && Math.abs(deltaDeg) > 0.05) {
        onBeginDragHistory();
        d.historyRecorded = true;
      }
      if (d.historyRecorded) {
        const rad = (deltaDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const updates: Record<string, Partial<PartContour['transform']>> = {};
        for (const s of d.snapshots) {
          const vx = s.origX - d.centerMm.x;
          const vy = s.origY - d.centerMm.y;
          updates[s.id] = {
            x: d.centerMm.x + vx * cos - vy * sin,
            y: d.centerMm.y + vx * sin + vy * cos,
            rotationDeg: normalizeAngleDeg(s.origRotDeg + deltaDeg),
          };
        }
        onBatchUpdatePartTransforms(updates);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    clearLongPress();
    activePointersRef.current.delete(e.pointerId);
    setActiveSnapGuide(null);

    if (dragRef.current.kind === 'move') {
      if (!dragRef.current.hasMoved && dragRef.current.toggleOnClickPartId) {
        onToggleSelectPart(dragRef.current.toggleOnClickPartId);
      }
      dragRef.current = { kind: 'none' };
    } else if (dragRef.current.kind === 'marquee') {
      if (marqueePreviewSet) {
        onSelectPartIds(Array.from(marqueePreviewSet));
      }
      setMarqueeBox(null);
      dragRef.current = { kind: 'none' };
    } else if (dragRef.current.kind === 'pinch' || activePointersRef.current.size === 0) {
      dragRef.current = { kind: 'none' };
    }

    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const point = toViewPoint(e.clientX - rect.left, e.clientY - rect.top);
    const sx = point.x;
    const sy = point.y;
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    hasUserAdjustedViewRef.current = true;
    setView((prev) => {
      const nextScale = Math.max(MIN_ZOOM_SCALE, Math.min(8, prev.scale * factor));
      const worldX = (sx - prev.panX) / prev.scale;
      const worldY = (prev.panY - sy) / prev.scale;
      return {
        scale: nextScale,
        panX: sx - worldX * nextScale,
        panY: sy + worldY * nextScale,
      };
    });
  };

  const zoomStep = useCallback(
    (multiplier: number) => {
      const cx = RULER_SIZE + (viewWidth - RULER_SIZE) * 0.5;
      const cy = RULER_SIZE + (viewHeight - RULER_SIZE) * 0.5;
      hasUserAdjustedViewRef.current = true;
      setView((prev) => {
        const nextScale = Math.max(MIN_ZOOM_SCALE, Math.min(8, prev.scale * multiplier));
        const worldX = (cx - prev.panX) / prev.scale;
        const worldY = (prev.panY - cy) / prev.scale;
        return {
          scale: nextScale,
          panX: cx - worldX * nextScale,
          panY: cy + worldY * nextScale,
        };
      });
    },
    [viewWidth, viewHeight],
  );

  useEffect(() => {
    onZoomScaleChange?.(view.scale);
  }, [view.scale, onZoomScaleChange]);

  useEffect(() => {
    if (!zoomActionsRef) return;
    zoomActionsRef.current = {
      zoomIn: () => zoomStep(1.25),
      zoomOut: () => zoomStep(1 / 1.25),
      fitBed: handleFitBedClick,
    };
    return () => {
      zoomActionsRef.current = null;
    };
  }, [zoomActionsRef, zoomStep, handleFitBedClick]);

  const cursorClass =
    spacePressed || activeTool === 'pan'
      ? 'cursor-grab active:cursor-grabbing'
      : activeTool === 'corner' || activeTool === 'route' || (activeTool === 'select' && multiSelectMode)
        ? 'cursor-crosshair'
        : 'cursor-default';

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0 min-h-0 overflow-hidden bg-slate-100">
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={`Plotter bed ${settings.bedWidth} by ${settings.bedHeight} mm with ${parts.length} ${parts.length === 1 ? 'part' : 'parts'}${rotatePortraitView ? ', rotated 90 degrees for portrait view' : ''}`}
        style={{ width: size.width, height: size.height }}
        className={`block touch-none ${cursorClass}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => {
          setCursorMm(null);
          setHoverCorner(null);
        }}
        onWheel={handleWheel}
      />

      {/* Subtle corner mode guidance banner when Pick Corner tool is active */}
      {activeTool === 'corner' && (
        <div
          role="status"
          aria-live="polite"
          className={`absolute bottom-3 ${rotatePortraitView ? 'left-3 right-3' : 'left-8 right-8'} sm:left-9 md:right-auto px-3 py-1.5 bg-slate-900/90 text-white text-[11px] sm:text-xs rounded-md pointer-events-none select-none`}
        >
          Tap or click any outline vertex to pin entry point
        </div>
      )}
      {activeTool === 'route' && (
        <div className={`absolute bottom-3 ${rotatePortraitView ? 'left-3 right-3' : 'left-8 right-8'} sm:left-9 md:right-auto max-w-md px-3 py-2 bg-slate-900/95 text-white text-[11px] sm:text-xs rounded-md shadow-md select-none space-y-2`}>
          <div>
            {routeEdit
              ? `Click open bed points for ${parts.find((part) => part.id === routeEdit.fromPartId)?.name ?? 'part'} → ${parts.find((part) => part.id === routeEdit.toPartId)?.name ?? 'part'} (${routeEdit.waypoints.length} pts)`
              : 'Choose a transition in the top Parts list to edit its custom route.'}
            {routeFeedback && (
              <span role="status" aria-live="polite" className="text-amber-300">
                {' '}· {routeFeedback}
              </span>
            )}
          </div>
          {routeEdit && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={onRemoveLastRouteWaypoint}
                disabled={routeEdit.waypoints.length === 0}
                className="min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                Undo point
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('cancel')}
                className="min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 rounded text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('clear')}
                className="min-h-[36px] sm:min-h-0 px-2.5 sm:px-2 py-1 text-[11px] font-medium bg-slate-800 hover:bg-slate-700 rounded text-amber-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
              >
                Auto route
              </button>
              <button
                type="button"
                onClick={() => onFinishTravelRoute('save')}
                disabled={routeEdit.waypoints.length === 0}
                className="min-h-[36px] sm:min-h-0 px-3 sm:px-2.5 py-1 text-[11px] font-medium bg-orange-600 hover:bg-orange-700 disabled:opacity-40 rounded text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300"
              >
                Save route
              </button>
            </div>
          )}
        </div>
      )}

      {/* Empty canvas guidance */}
      {parts.length === 0 && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none p-4">
          <div className="text-center px-5 py-4 bg-white/95 border border-slate-200 rounded-md shadow-xs max-w-xs">
            <p className="text-sm font-semibold text-slate-800">Plotter Bed Empty</p>
            <p className="text-xs text-slate-500 mt-1">
              Choose Add file in the toolbar to add an SVG or DXF, or open Samples to explore an example.
            </p>
          </div>
        </div>
      )}

      {/* Bottom-right live mouse crosshair readout (desktop) */}
      {cursorMm && (
        <div className="hidden md:flex items-center gap-2 absolute bottom-3 right-3 px-2 py-1 bg-white/95 border border-slate-200 rounded font-mono text-[11px] tabular-nums text-slate-600 pointer-events-none select-none">
          {(() => {
            const displayPt =
              activeSnapGuide && settings.snapEnabled
                ? {
                    x: activeSnapGuide.x?.coordMm ?? cursorMm.x,
                    y: activeSnapGuide.y?.coordMm ?? cursorMm.y,
                  }
                : activeTool === 'route' && settings.snapEnabled && settings.gridSnapMm > 0
                  ? snapPointToGrid(cursorMm, settings.gridSnapMm)
                  : cursorMm;
            return (
              <span>
                {displayPt.x.toFixed(1)}, {displayPt.y.toFixed(1)} mm
              </span>
            );
          })()}
          {settings.snapEnabled && (
            <>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span className="text-blue-700 font-medium">
                Snap {formatGridStepLabel(settings.gridSnapMm)} mm
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
