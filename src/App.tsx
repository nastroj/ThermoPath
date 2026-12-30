import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CANVAS_TOOL,
  type AppView,
  type CanvasTool,
  type CustomTravelRouteEdit,
  type ImportUnit,
  type LayerVisibility,
  type MachineSettings,
  type OptimizationSummary,
  type PartContour,
  type SampleSet,
  type SegmentKind,
} from './types/cad';
import {
  detectCorners,
  getBoundingBox,
  getWorldPoints,
  isPointInPolygon,
  pointToSegmentDist,
  samplePointAtDistance,
} from './core/geometry';
import { findImportPlacement } from './core/placement';
import {
  computeToolpath,
  validateLayoutAndToolpath,
} from './core/optimizer';
import { OptimizeCancelledError, runOptimizeAsync } from './core/runOptimizeAsync';
import {
  loadCanvasTool,
  loadJob,
  loadLayerVisibility,
  loadMachineSettings,
  saveCanvasTool,
  saveJob,
  saveLayerVisibility,
  saveMachineSettings,
} from './core/storage';
import { TopBar } from './components/TopBar';
import { DraftingCanvas } from './components/DraftingCanvas';
import { SimulationBar } from './components/SimulationBar';
import { InspectorPanel } from './components/InspectorPanel';
import { OptimizeProgressModal } from './components/OptimizeProgressModal';

const ExportView = lazy(() => import('./components/ExportView').then((module) => ({ default: module.ExportView })));
const SamplesView = lazy(() => import('./components/SamplesView').then((module) => ({ default: module.SamplesView })));

const MAX_HISTORY = 30;

function cloneParts(parts: PartContour[]): PartContour[] {
  return parts.map((p) => ({
    ...p,
    transform: { ...p.transform },
    originalTransform: { ...p.originalTransform },
    customTravelRoutes: p.customTravelRoutes
      ? Object.fromEntries(
          Object.entries(p.customTravelRoutes).map(([toPartId, points]) => [
            toPartId,
            points.map((point) => ({ ...point })),
          ]),
        )
      : undefined,
    localPoints: p.localPoints,
    localHoles: p.localHoles,
    corners: p.corners,
  }));
}

export default function App() {
  const [settings, setSettings] = useState<MachineSettings>(() => loadMachineSettings());
  const [parts, setParts] = useState<PartContour[]>(() => loadJob());
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<AppView>('workspace');
  const [activeTool, setActiveTool] = useState<CanvasTool>(() => loadCanvasTool());
  const lastNonRouteToolRef = useRef<CanvasTool>(activeTool === 'route' ? DEFAULT_CANVAS_TOOL : activeTool);
  const [routeEdit, setRouteEdit] = useState<CustomTravelRouteEdit | null>(null);
  const [layers, setLayers] = useState<LayerVisibility>(() => loadLayerVisibility());
  const [importUnit, setImportUnit] = useState<ImportUnit>('auto');
  const [importStatus, setImportStatus] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [lastSummary, setLastSummary] = useState<OptimizationSummary | null>(null);
  const [optimizingJob, setOptimizingJob] = useState<{ label: string; partCount: number } | null>(null);
  const isOptimizingRef = useRef(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );
  const [canvasZoomScale, setCanvasZoomScale] = useState(0.65);
  const canvasZoomActionsRef = useRef<{
    zoomIn: () => void;
    zoomOut: () => void;
    fitBed: () => void;
  } | null>(null);
  const inspectorButtonRef = useRef<HTMLButtonElement>(null);
  const [autoRotatePortrait, setAutoRotatePortrait] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 && window.innerHeight > window.innerWidth : false,
  );
  const [isPortraitCanvas, setIsPortraitCanvas] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 && window.innerHeight > window.innerWidth : false,
  );
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 || window.innerHeight < 600 : false,
  );
  const hasUserManuallyToggledOrientationRef = useRef(false);

  const handleToggleRotatePortrait = useCallback(() => {
    hasUserManuallyToggledOrientationRef.current = true;
    setAutoRotatePortrait((prev) => !prev);
  }, []);

  useEffect(() => {
    const handleResize = () => {
      const activeEl = document.activeElement;
      const isEditingInput =
        activeEl instanceof HTMLElement &&
        (activeEl.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName));
      if (isEditingInput) return;

      const isNarrowMobile = window.innerWidth < 640 && window.innerHeight > window.innerWidth;
      const isMobile = window.innerWidth < 1024 || window.innerHeight < 600;
      setIsMobileViewport(isMobile);
      if (!hasUserManuallyToggledOrientationRef.current) {
        setAutoRotatePortrait(isNarrowMobile);
      }
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
    };
  }, []);

  // Undo / Redo stacks
  const [undoStack, setUndoStack] = useState<PartContour[][]>([]);
  const [redoStack, setRedoStack] = useState<PartContour[][]>([]);

  // Simulation playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [progressDistMm, setProgressDistMm] = useState(0);
  const [speedMultiplier, setSpeedMultiplier] = useState(8);
  const lastFrameRef = useRef<number | null>(null);
  const progressDistRef = useRef(0);

  const updateProgressDist = useCallback((distMm: number) => {
    progressDistRef.current = distMm;
    setProgressDistMm(distMm);
  }, []);

  const resetSimulation = useCallback(() => {
    lastFrameRef.current = null;
    setIsPlaying(false);
    updateProgressDist(0);
  }, [updateProgressDist]);

  const handleChangeView = useCallback((nextView: AppView) => {
    if (nextView !== 'workspace') {
      lastFrameRef.current = null;
      setIsPlaying(false);
    }
    setActiveView(nextView);
  }, []);

  // Coalesce rapid edits, while still saving the latest job when leaving.
  useEffect(() => {
    const save = () => saveJob(parts);
    const timer = window.setTimeout(save, 250);
    window.addEventListener('pagehide', save);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', save);
    };
  }, [parts]);

  // Persist settings, active tool, and layer visibility locally
  useEffect(() => {
    saveMachineSettings(settings);
  }, [settings]);

  useEffect(() => {
    if (activeTool !== 'route') {
      lastNonRouteToolRef.current = activeTool;
    }
    saveCanvasTool(activeTool);
  }, [activeTool]);

  useEffect(() => {
    saveLayerVisibility(layers);
  }, [layers]);

  const pushHistory = useCallback((snapshot: PartContour[]) => {
    setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), cloneParts(snapshot)]);
    setRedoStack([]);
  }, []);

  const toolpath = useMemo(() => computeToolpath(parts, settings), [parts, settings]);
  const validation = useMemo(
    () => validateLayoutAndToolpath(parts, toolpath, settings),
    [parts, toolpath, settings],
  );

  // Keep simulation cursor clamped when path shortens
  useEffect(() => {
    if (progressDistRef.current > toolpath.totalLengthMm) {
      updateProgressDist(toolpath.totalLengthMm);
    }
  }, [toolpath.totalLengthMm, updateProgressDist]);

  // Animated hot-wire playback loop
  useEffect(() => {
    if (!isPlaying || toolpath.totalLengthMm <= 0.1) {
      lastFrameRef.current = null;
      return;
    }

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      updateProgressDist(toolpath.totalLengthMm);
      setIsPlaying(false);
      return;
    }

    let rafId = 0;
    let cancelled = false;
    const step = (now: number) => {
      if (cancelled) return;
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const dtSec = Math.min(0.1, (now - lastFrameRef.current) / 1000);
      lastFrameRef.current = now;

      const prev = progressDistRef.current;
      const next = prev + settings.feedRateMmPerSec * speedMultiplier * dtSec * 3.2;

      if (next >= toolpath.totalLengthMm) {
        updateProgressDist(toolpath.totalLengthMm);
        setIsPlaying(false);
        return;
      }

      updateProgressDist(next);
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelled = true;
      lastFrameRef.current = null;
      cancelAnimationFrame(rafId);
    };
  }, [
    isPlaying,
    toolpath.totalLengthMm,
    settings.feedRateMmPerSec,
    speedMultiplier,
    updateProgressDist,
  ]);

  // Live interpolated simulation coordinate & segment kind
  const simSample = useMemo(() => {
    const sample = samplePointAtDistance(
      toolpath.polyline,
      toolpath.cumulativeDist,
      progressDistMm,
    );
    let kind: SegmentKind | null = null;
    if (toolpath.segments.length > 0) {
      // Segments are emitted in cumulative distance order. Find the first
      // matching segment without scanning the entire path on every frame.
      const segments = toolpath.segments;
      let lo = 0;
      let hi = segments.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (segments[mid].endDistMm + 0.01 < progressDistMm) lo = mid + 1;
        else hi = mid;
      }
      const candidate = segments[lo];
      const seg = candidate && progressDistMm >= candidate.startDistMm
        ? candidate
        : segments[segments.length - 1];
      kind = seg.kind;
    }
    return { point: sample.point, kind };
  }, [toolpath, progressDistMm]);

  const handleUpdateSettings = useCallback((patch: Partial<MachineSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
    if (patch.minCornerAngleDeg !== undefined) {
      const angle = patch.minCornerAngleDeg;
      setParts((currParts) =>
        currParts.map((p) => ({
          ...p,
          corners: detectCorners(p.localPoints, angle),
        })),
      );
    }
  }, []);

  const handleToggleLayer = useCallback((key: keyof LayerVisibility) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleImportFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;

      const addedParts: PartContour[] = [];
      const warnings: string[] = [];
      const unitNotes: string[] = [];
      let orderCursor = parts.length;

      try {
        for (const file of list) {
          const text = await file.text();
          const ext = file.name.toLowerCase().split('.').pop() ?? '';
          let res;
          if (ext === 'svg') {
            const { parseSvgToParts } = await import('./core/svgParser');
            res = parseSvgToParts(
              text,
              file.name,
              importUnit,
              settings.minCornerAngleDeg,
              orderCursor,
              settings.bedWidth,
              settings.bedHeight,
            );
          } else if (ext === 'dxf') {
            const { parseDxfToParts } = await import('./core/dxfParser');
            res = parseDxfToParts(
              text,
              file.name,
              importUnit,
              settings.minCornerAngleDeg,
              orderCursor,
              settings.bedWidth,
              settings.bedHeight,
            );
          } else {
            throw new Error(`Unsupported file type ".${ext}". Please import SVG or DXF files.`);
          }

          const placement = findImportPlacement(
            res.parts,
            [...parts, ...addedParts],
            settings.bedWidth,
            settings.bedHeight,
            settings.clearanceMm,
          );
          if (!placement) {
            warnings.push(`No free bed position was found for ${file.name}; check for overlaps or resize the file.`);
          }
          const offset = placement ?? { x: 0, y: 0 };
          const importGroupId = crypto.randomUUID();
          addedParts.push(
            ...res.parts.map((part) => ({
              ...part,
              importGroupId,
              importFileName: file.name,
              transform: {
                ...part.transform,
                x: part.transform.x + offset.x,
                y: part.transform.y + offset.y,
              },
              originalTransform: {
                ...part.originalTransform,
                x: part.originalTransform.x + offset.x,
                y: part.originalTransform.y + offset.y,
              },
            })),
          );
          orderCursor += res.parts.length;
          unitNotes.push(res.detectedUnit);
          warnings.push(...res.warnings);
        }

        if (addedParts.length > 0) {
          pushHistory(parts);
          setParts((prev) => [...prev, ...addedParts]);
          setSelectedPartId(addedParts[0].id);
          setLastSummary(null);
          resetSimulation();
          const uniqueUnits = Array.from(new Set(unitNotes)).join(', ');
          const msg =
            warnings.length > 0
              ? `Imported ${addedParts.length} contour(s) [${uniqueUnits}]. ${warnings.join(' ')}`
              : `Imported ${addedParts.length} contour(s) [${uniqueUnits}].`;
          setImportStatus({ kind: warnings.length > 0 ? 'error' : 'ok', message: msg });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to parse file.';
        setImportStatus({ kind: 'error', message });
      }
    },
    [
      parts,
      importUnit,
      settings.minCornerAngleDeg,
      settings.bedWidth,
      settings.bedHeight,
      settings.clearanceMm,
      pushHistory,
      resetSimulation,
    ],
  );

  const handleOptimize = useCallback(async () => {
    if (parts.length === 0 || isOptimizingRef.current) return;
    isOptimizingRef.current = true;
    resetSimulation();
    const prevParts = cloneParts(parts);
    const activeSettings = settings;
    setOptimizingJob({
      label: 'Top-down quality optimization',
      partCount: prevParts.length,
    });
    try {
      const [result] = await Promise.all([
        runOptimizeAsync(prevParts, activeSettings),
        new Promise((resolve) => setTimeout(resolve, 220)),
      ]);
      pushHistory(prevParts);
      setParts(result.parts);
      setLastSummary(result.summary);
      resetSimulation();
      setImportStatus(null);
    } catch (err) {
      if (!(err instanceof OptimizeCancelledError)) {
        const message = err instanceof Error ? err.message : 'Path optimization failed.';
        setImportStatus({ kind: 'error', message });
      }
    } finally {
      isOptimizingRef.current = false;
      setOptimizingJob(null);
    }
  }, [parts, settings, pushHistory, resetSimulation]);

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setRedoStack((r) => [...r, cloneParts(parts)]);
      setParts(last);
      return prev.slice(0, -1);
    });
  }, [parts]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setUndoStack((u) => [...u, cloneParts(parts)]);
      setParts(last);
      return prev.slice(0, -1);
    });
  }, [parts]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (optimizingJob) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
      } else if (key === 'y') {
        event.preventDefault();
        handleRedo();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleRedo, handleUndo, optimizingJob]);

  const handleBeginDragHistory = useCallback(() => {
    pushHistory(parts);
  }, [parts, pushHistory]);

  const handleUpdatePartTransform = useCallback(
    (partId: string, patch: Partial<PartContour['transform']>, recordHistory = false) => {
      if (recordHistory) pushHistory(parts);
      setParts((prev) =>
        prev.map((p) => (p.id === partId ? { ...p, transform: { ...p.transform, ...patch } } : p)),
      );
    },
    [parts, pushHistory],
  );

  const handleResizePart = useCallback(
    (partId: string, width: number, height: number) => {
      const part = parts.find((item) => item.id === partId);
      if (!part) return;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;

      const bounds = getBoundingBox(part.localPoints);
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const scaleX = width / bounds.width;
      const scaleY = height / bounds.height;
      const centerX = (bounds.minX + bounds.maxX) * 0.5;
      const centerY = (bounds.minY + bounds.maxY) * 0.5;
      const scalePoints = (points: PartContour['localPoints']) =>
        points.map((point) => ({
          x: (point.x - centerX) * scaleX,
          y: (point.y - centerY) * scaleY,
        }));

      const localPoints = scalePoints(part.localPoints);
      const resizedPart = {
        ...part,
        localPoints,
        localHoles: part.localHoles?.map(scalePoints),
        corners: detectCorners(localPoints, settings.minCornerAngleDeg),
      };
      const placement = findImportPlacement(
        [resizedPart],
        parts.filter((item) => item.id !== partId),
        settings.bedWidth,
        settings.bedHeight,
        settings.clearanceMm,
        { x: 0, y: 0 },
      );
      if (!placement) {
        setImportStatus({
          kind: 'error',
          message: 'Resize cancelled: the part does not fit in the available bed space.',
        });
        return;
      }
      const positionedPart = {
        ...resizedPart,
        transform: {
          ...resizedPart.transform,
          x: resizedPart.transform.x + placement.x,
          y: resizedPart.transform.y + placement.y,
        },
        originalTransform: {
          ...resizedPart.originalTransform,
          x: resizedPart.originalTransform.x + placement.x,
          y: resizedPart.originalTransform.y + placement.y,
        },
      };

      pushHistory(parts);
      setParts((prev) =>
        prev.map((item) => (item.id === partId ? positionedPart : item)),
      );
      setImportStatus(null);
    },
    [
      parts,
      pushHistory,
      settings.bedHeight,
      settings.bedWidth,
      settings.clearanceMm,
      settings.minCornerAngleDeg,
    ],
  );

  const handleResizeImportGroup = useCallback(
    (importGroupId: string, width: number, height: number) => {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
      if (width > settings.bedWidth || height > settings.bedHeight) {
        setImportStatus({
          kind: 'error',
          message: 'Resize cancelled: the requested file dimensions exceed the plotter bed.',
        });
        return;
      }
      const groupParts = parts.filter((part) => part.importGroupId === importGroupId);
      if (groupParts.length === 0) return;
      const bounds = getBoundingBox(groupParts.flatMap((part) => getWorldPoints(part)));
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const scaleX = width / bounds.width;
      const scaleY = height / bounds.height;
      const centerX = (bounds.minX + bounds.maxX) * 0.5;
      const centerY = (bounds.minY + bounds.maxY) * 0.5;
      const scaleLocalPoint = (point: PartContour['localPoints'][number], transform: PartContour['transform']) => {
        const radians = transform.rotationDeg * Math.PI / 180;
        const cos = Math.cos(radians);
        const sin = Math.sin(radians);
        const flippedX = transform.flipX ? -point.x : point.x;
        const flippedY = transform.flipY ? -point.y : point.y;
        const worldX = (flippedX * cos - flippedY * sin) * scaleX;
        const worldY = (flippedX * sin + flippedY * cos) * scaleY;
        const localX = worldX * cos + worldY * sin;
        const localY = -worldX * sin + worldY * cos;
        return {
          x: transform.flipX ? -localX : localX,
          y: transform.flipY ? -localY : localY,
        };
      };
      const scaleTranslation = (transform: PartContour['transform']) => ({
        ...transform,
        x: centerX + (transform.x - centerX) * scaleX,
        y: centerY + (transform.y - centerY) * scaleY,
      });

      const resizedGroup = groupParts.map((part) => {
        const localPoints = part.localPoints.map((point) =>
          scaleLocalPoint(point, part.transform),
        );
        return {
          ...part,
          localPoints,
          localHoles: part.localHoles?.map((hole) =>
            hole.map((point) => scaleLocalPoint(point, part.transform)),
          ),
          transform: scaleTranslation(part.transform),
          originalTransform: scaleTranslation(part.originalTransform),
          corners: detectCorners(localPoints, settings.minCornerAngleDeg),
        };
      });
      const otherParts = parts.filter((part) => part.importGroupId !== importGroupId);
      const placement = findImportPlacement(
        resizedGroup,
        otherParts,
        settings.bedWidth,
        settings.bedHeight,
        settings.clearanceMm,
        { x: 0, y: 0 },
      );
      if (!placement) {
        setImportStatus({
          kind: 'error',
          message: 'Resize cancelled: the resized file does not fit in the remaining bed space.',
        });
        return;
      }

      const positionedGroup = resizedGroup.map((part) => ({
        ...part,
        transform: {
          ...part.transform,
          x: part.transform.x + placement.x,
          y: part.transform.y + placement.y,
        },
        originalTransform: {
          ...part.originalTransform,
          x: part.originalTransform.x + placement.x,
          y: part.originalTransform.y + placement.y,
        },
      }));
      const positionedById = new Map(positionedGroup.map((part) => [part.id, part]));
      pushHistory(parts);
      setParts((prev) => prev.map((part) => positionedById.get(part.id) ?? part));
      setLastSummary(null);
      setProgressDistMm(0);
      setIsPlaying(false);
      setImportStatus(null);
    },
    [
      parts,
      pushHistory,
      settings.bedHeight,
      settings.bedWidth,
      settings.clearanceMm,
      settings.minCornerAngleDeg,
    ],
  );

  const handleResetPartTransform = useCallback(
    (partId: string) => {
      pushHistory(parts);
      setParts((prev) =>
        prev.map((p) =>
          p.id === partId
            ? { ...p, transform: { ...p.originalTransform }, pinnedEntryCornerIndex: null, pinnedExitCornerIndex: null }
            : p,
        ),
      );
    },
    [parts, pushHistory],
  );

  const handlePinCorner = useCallback(
    (partId: string, cornerIndex: number, asExit: boolean) => {
      pushHistory(parts);
      setSettings((prev) => (prev.respectPinnedCorners ? prev : { ...prev, respectPinnedCorners: true }));
      setParts((prev) =>
        prev.map((p) => {
          if (p.id !== partId) return p;
          if (asExit) {
            return {
              ...p,
              pinnedExitCornerIndex: p.pinnedExitCornerIndex === cornerIndex ? null : cornerIndex,
            };
          }
          return {
            ...p,
            pinnedEntryCornerIndex: p.pinnedEntryCornerIndex === cornerIndex ? null : cornerIndex,
          };
        }),
      );
    },
    [parts, pushHistory],
  );

  const handleSetPinnedCorner = useCallback(
    (partId: string, cornerIndex: number | null, asExit = false) => {
      pushHistory(parts);
      if (cornerIndex !== null) {
        setSettings((prev) => (prev.respectPinnedCorners ? prev : { ...prev, respectPinnedCorners: true }));
      }
      setParts((prev) =>
        prev.map((p) =>
          p.id === partId
            ? {
                ...p,
                ...(asExit
                  ? { pinnedExitCornerIndex: cornerIndex }
                  : { pinnedEntryCornerIndex: cornerIndex }),
              }
            : p,
        ),
      );
    },
    [parts, pushHistory],
  );

  const handleEditTravelRoute = useCallback(
    (fromPartId: string, toPartId: string) => {
      const fromPart = parts.find((part) => part.id === fromPartId);
      setRouteEdit({
        fromPartId,
        toPartId,
        waypoints: (fromPart?.customTravelRoutes?.[toPartId] ?? []).map((point) => ({ ...point })),
      });
      setActiveTool('route');
    },
    [parts],
  );

  const handleAddTravelWaypoint = useCallback(
    (point: { x: number; y: number }) => {
      if (!routeEdit) return false;
      if (
        point.x < 0 ||
        point.x > settings.bedWidth ||
        point.y < 0 ||
        point.y > settings.bedHeight ||
        routeEdit.waypoints.some((waypoint) => Math.hypot(point.x - waypoint.x, point.y - waypoint.y) < 2)
      ) {
        return false;
      }

      const tooCloseToPart = parts.some((part) => {
        const outline = getWorldPoints(part);
        if (isPointInPolygon(point, outline)) return true;
        return outline.some((vertex, index) =>
          pointToSegmentDist(point, vertex, outline[(index + 1) % outline.length]) < 2,
        );
      });
      if (tooCloseToPart) return false;

      setRouteEdit((current) =>
        current ? { ...current, waypoints: [...current.waypoints, { ...point }] } : current,
      );
      return true;
    },
    [parts, routeEdit, settings.bedHeight, settings.bedWidth],
  );

  const handleRemoveLastTravelWaypoint = useCallback(() => {
    setRouteEdit((current) =>
      current ? { ...current, waypoints: current.waypoints.slice(0, -1) } : current,
    );
  }, []);

  const handleFinishTravelRoute = useCallback(
    (action: 'save' | 'clear' | 'cancel') => {
      if (action !== 'cancel' && routeEdit) {
        const fromPart = parts.find((part) => part.id === routeEdit.fromPartId);
        const toPart = parts.find((part) => part.id === routeEdit.toPartId);
        const hasExistingRoute = Boolean(
          fromPart?.customTravelRoutes?.[routeEdit.toPartId] ||
            toPart?.customTravelRoutes?.[routeEdit.fromPartId],
        );
        const waypoints = action === 'save' ? routeEdit.waypoints : [];
        if (waypoints.length > 0 || hasExistingRoute) {
          pushHistory(parts);
          setParts((prev) =>
            prev.map((part) => {
              if (part.id !== routeEdit.fromPartId && part.id !== routeEdit.toPartId) return part;
              const routes = { ...part.customTravelRoutes };
              if (waypoints.length > 0) {
                if (part.id === routeEdit.fromPartId) {
                  routes[routeEdit.toPartId] = waypoints.map((point) => ({ ...point }));
                } else {
                  routes[routeEdit.fromPartId] = [...waypoints]
                    .reverse()
                    .map((point) => ({ ...point }));
                }
              } else {
                delete routes[routeEdit.fromPartId === part.id ? routeEdit.toPartId : routeEdit.fromPartId];
              }
              return {
                ...part,
                customTravelRoutes: Object.keys(routes).length > 0 ? routes : undefined,
              };
            }),
          );
        }
      }
      setRouteEdit(null);
      setActiveTool(lastNonRouteToolRef.current);
    },
    [parts, pushHistory, routeEdit],
  );

  const handleMoveOrder = useCallback(
    (partId: string, dir: -1 | 1) => {
      const sorted = [...parts].sort((a, b) => a.order - b.order);
      const idx = sorted.findIndex((p) => p.id === partId);
      const swapIdx = idx + dir;
      if (idx === -1 || swapIdx < 0 || swapIdx >= sorted.length) return;
      pushHistory(parts);
      const temp = sorted[idx];
      sorted[idx] = sorted[swapIdx];
      sorted[swapIdx] = temp;
      setParts(sorted.map((p, i) => ({ ...p, order: i })));
    },
    [parts, pushHistory],
  );

  const handleToggleLock = useCallback((partId: string) => {
    setParts((prev) => prev.map((p) => (p.id === partId ? { ...p, locked: !p.locked } : p)));
  }, []);

  const handleDuplicatePart = useCallback(
    (partId: string, count = 1) => {
      const orig = parts.find((p) => p.id === partId);
      if (!orig) return;
      pushHistory(parts);
      const copies = Array.from({ length: count }, (_, n): PartContour => ({
        ...orig,
        id: `${orig.id}_copy_${Date.now()}_${n}`,
        name: `${orig.name} copy`,
        order: parts.length + n,
        locked: false,
        customTravelRoutes: undefined,
        transform: {
          ...orig.transform,
          x: Math.min(settings.bedWidth - 40, orig.transform.x + 40),
          y: Math.min(settings.bedHeight - 40, orig.transform.y + 30),
        },
        originalTransform: { ...orig.transform },
      }));
      setParts((prev) => [...prev, ...copies]);
      setSelectedPartId(copies[0].id);
    },
    [parts, settings.bedWidth, settings.bedHeight, pushHistory],
  );

  const handleDeletePart = useCallback(
    (partId: string) => {
      pushHistory(parts);
      setParts((prev) =>
        prev
          .filter((p) => p.id !== partId)
          .sort((a, b) => a.order - b.order)
          .map((p, idx) => {
            const routes = { ...p.customTravelRoutes };
            delete routes[partId];
            return {
              ...p,
              order: idx,
              customTravelRoutes: Object.keys(routes).length > 0 ? routes : undefined,
            };
          }),
      );
      if (routeEdit?.fromPartId === partId || routeEdit?.toPartId === partId) {
        setRouteEdit(null);
        setActiveTool(lastNonRouteToolRef.current);
      }
      if (selectedPartId === partId) setSelectedPartId(null);
    },
    [parts, routeEdit, selectedPartId, pushHistory],
  );

  const handleClearAll = useCallback(() => {
    if (parts.length === 0) return;
    pushHistory(parts);
    setParts([]);
    setRouteEdit(null);
    setActiveTool((prev) => (prev === 'route' ? lastNonRouteToolRef.current : prev));
    setSelectedPartId(null);
    setLastSummary(null);
    resetSimulation();
    setImportStatus({ kind: 'ok', message: 'Cleared bed for new file. Press Undo (Ctrl+Z) to restore.' });
  }, [parts, pushHistory, resetSimulation]);

  const handleLoadSample = useCallback(
    async (sample: SampleSet, shouldOptimize: boolean) => {
      if (isOptimizingRef.current) return;
      resetSimulation();
      setRouteEdit(null);
      setActiveTool((prev) => (prev === 'route' ? lastNonRouteToolRef.current : prev));
      const prevParts = cloneParts(parts);
      const loaded = sample.buildParts(settings.minCornerAngleDeg);

      if (!shouldOptimize) {
        pushHistory(prevParts);
        setParts(loaded);
        setLastSummary(null);
        setSelectedPartId(null);
        resetSimulation();
        setImportStatus({ kind: 'ok', message: `Loaded "${sample.title}" (${sample.partCount} parts).` });
        setActiveView('workspace');
        return;
      }

      isOptimizingRef.current = true;
      setOptimizingJob({ label: sample.title, partCount: loaded.length });
      try {
        const [result] = await Promise.all([
          runOptimizeAsync(loaded, settings),
          new Promise((resolve) => setTimeout(resolve, 220)),
        ]);
        pushHistory(prevParts);
        setParts(result.parts);
        setLastSummary(result.summary);
        setSelectedPartId(null);
        resetSimulation();
        setImportStatus({ kind: 'ok', message: `Loaded "${sample.title}" (${sample.partCount} parts).` });
        setActiveView('workspace');
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to optimize sample.';
        setImportStatus({ kind: 'error', message });
      } finally {
        isOptimizingRef.current = false;
        setOptimizingJob(null);
      }
    },
    [parts, settings, pushHistory, resetSimulation],
  );

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      if (!prev && progressDistRef.current >= toolpath.totalLengthMm - 0.5) {
        updateProgressDist(0);
      }
      return !prev;
    });
  }, [toolpath.totalLengthMm, updateProgressDist]);

  const handleRestartSim = useCallback(() => {
    resetSimulation();
  }, [resetSimulation]);

  const handleCloseSidebar = useCallback(() => {
    setSidebarOpen(false);
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      requestAnimationFrame(() => inspectorButtonRef.current?.focus());
    }
  }, []);

  return (
    <div className="h-dvh w-full flex flex-col overflow-hidden bg-slate-50 text-slate-900">
      <TopBar
        activeView={activeView}
        onChangeView={handleChangeView}
        activeTool={activeTool}
        snapEnabled={settings.snapEnabled}
        gridSnapMm={settings.gridSnapMm}
        layers={layers}
        onChangeTool={setActiveTool}
        onToggleSnap={() => handleUpdateSettings({ snapEnabled: !settings.snapEnabled })}
        onToggleLayer={handleToggleLayer}
        parts={parts}
        selectedPartId={selectedPartId}
        toolpath={toolpath}
        routeEdit={routeEdit}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        isOptimizing={optimizingJob !== null}
        onNewFile={handleClearAll}
        onImportFiles={(files) => {
          void handleImportFiles(files);
          setActiveView('workspace');
        }}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onSelectPart={setSelectedPartId}
        onMoveOrder={handleMoveOrder}
        onEditTravelRoute={handleEditTravelRoute}
        onToggleLock={handleToggleLock}
        onDeletePart={handleDeletePart}
        onQuickExport={() => handleChangeView('export')}
        showPortraitRotate={isMobileViewport || isPortraitCanvas}
        autoRotatePortrait={autoRotatePortrait}
        onToggleRotatePortrait={handleToggleRotatePortrait}
        isSidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((open) => !open)}
        inspectorButtonRef={inspectorButtonRef}
      />

      {activeView === 'workspace' && (
        <main className="relative flex-1 min-h-0 flex overflow-hidden">
          {sidebarOpen && (
            <div
              onClick={() => setSidebarOpen(false)}
              aria-hidden="true"
              className="fixed inset-0 z-30 bg-slate-900/35 backdrop-blur-[1px] lg:hidden"
            />
          )}

          <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
            <DraftingCanvas
              parts={parts}
              selectedPartId={selectedPartId}
              settings={settings}
              toolpath={toolpath}
              validation={validation}
              activeTool={activeTool}
              layers={layers}
              simulationDistMm={progressDistMm}
              isSimulating={isPlaying}
              onChangeTool={setActiveTool}
              onSelectPart={setSelectedPartId}
              onUpdatePartTransform={(id, patch) => handleUpdatePartTransform(id, patch, false)}
              onBeginDragHistory={handleBeginDragHistory}
              onPinCorner={handlePinCorner}
              routeEdit={routeEdit}
              onAddRouteWaypoint={handleAddTravelWaypoint}
              onRemoveLastRouteWaypoint={handleRemoveLastTravelWaypoint}
              onFinishTravelRoute={handleFinishTravelRoute}
              zoomActionsRef={canvasZoomActionsRef}
              onZoomScaleChange={setCanvasZoomScale}
              autoRotatePortrait={autoRotatePortrait}
              onIsPortraitChange={setIsPortraitCanvas}
            />
            <SimulationBar
              toolpath={toolpath}
              isPlaying={isPlaying}
              progressDistMm={progressDistMm}
              speedMultiplier={speedMultiplier}
              currentPoint={simSample.point}
              currentKind={simSample.kind}
              canOptimize={parts.length > 0 && !routeEdit}
              isOptimizing={optimizingJob !== null}
              zoomScale={canvasZoomScale}
              onZoomIn={() => canvasZoomActionsRef.current?.zoomIn()}
              onZoomOut={() => canvasZoomActionsRef.current?.zoomOut()}
              onFitBed={() => canvasZoomActionsRef.current?.fitBed()}
              onTogglePlay={handleTogglePlay}
              onRestart={handleRestartSim}
              onScrub={(d) => {
                setIsPlaying(false);
                updateProgressDist(d);
              }}
              onChangeSpeed={setSpeedMultiplier}
              onOptimize={handleOptimize}
            />
          </div>

          {sidebarOpen && (
            <InspectorPanel
              parts={parts}
              selectedPartId={selectedPartId}
              settings={settings}
              toolpath={toolpath}
              validation={validation}
              lastSummary={lastSummary}
              importUnit={importUnit}
              importStatus={importStatus}
              isOptimizing={optimizingJob !== null}
              onChangeImportUnit={setImportUnit}
              onImportFiles={handleImportFiles}
              onUpdateSettings={handleUpdateSettings}
              onUpdatePartTransform={handleUpdatePartTransform}
              onResizePart={handleResizePart}
              onResizeImportGroup={handleResizeImportGroup}
              onResetPartTransform={handleResetPartTransform}
              onDuplicatePart={handleDuplicatePart}
              onClearPin={(id) => handleSetPinnedCorner(id, null)}
              onSetPinnedCorner={handleSetPinnedCorner}
              onSetPinnedExitCorner={(id, index) => handleSetPinnedCorner(id, index, true)}
              onClose={handleCloseSidebar}
            />
          )}
        </main>
      )}

      <Suspense fallback={<div role="status" className="p-4">Loading view…</div>}>
      {activeView === 'export' && (
        <ExportView
          parts={parts}
          toolpath={toolpath}
          settings={settings}
          validation={validation}
          onUpdateSettings={handleUpdateSettings}
          onBackToWorkspace={() => setActiveView('workspace')}
        />
      )}

      {activeView === 'samples' && (
        <SamplesView
          minCornerAngleDeg={settings.minCornerAngleDeg}
          isOptimizing={optimizingJob !== null}
          onLoadSample={handleLoadSample}
          onBackToWorkspace={() => setActiveView('workspace')}
        />
      )}
      </Suspense>

      <OptimizeProgressModal
        open={optimizingJob !== null}
        label={optimizingJob?.label ?? ''}
        partCount={optimizingJob?.partCount ?? 0}
      />
    </div>
  );
}
