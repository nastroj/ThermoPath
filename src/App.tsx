import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import {
  DEFAULT_CANVAS_TOOL,
  getDefaultRemnantSideForStartEdge,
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
import {
  flipSelectedPartsAroundCenter,
  getCommonGroupInfo,
  getSelectionBounds,
  getTargetSelectionIds,
  groupSelectedParts,
  nextGroupName,
  rotateSelectedPartsAroundCenter,
  scaleSelectedPartsAroundCenter,
  toggleSelectionTarget,
  translateSelectedParts,
  ungroupSelectedParts,
} from './core/assembly';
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
import { OptimizeProgressModal } from './components/OptimizeProgressModal';
import type { ImportPreviewData, StagedImportFile } from './components/ImportFileModal';

const ExportView = lazy(() => import('./components/ExportView').then((module) => ({ default: module.ExportView })));
const SamplesView = lazy(() => import('./components/SamplesView').then((module) => ({ default: module.SamplesView })));
const OptionsModal = lazy(() => import('./components/OptionsModal').then((module) => ({ default: module.OptionsModal })));
const PathStatsModal = lazy(() => import('./components/PathStatsModal').then((module) => ({ default: module.PathStatsModal })));
const PropertiesModal = lazy(() => import('./components/PropertiesModal').then((module) => ({ default: module.PropertiesModal })));
const ImportFileModal = lazy(() => import('./components/ImportFileModal').then((module) => ({ default: module.ImportFileModal })));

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
  const [selectedPartIds, setSelectedPartIds] = useState<string[]>([]);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const validSelectedPartIds = useMemo(() => {
    if (selectedPartIds.length === 0) return [];
    const idSet = new Set(parts.map((p) => p.id));
    return selectedPartIds.filter((id) => idSet.has(id));
  }, [parts, selectedPartIds]);
  const [activeView, setActiveView] = useState<AppView>('workspace');
  const [activeTool, setActiveTool] = useState<CanvasTool>(() => loadCanvasTool());
  const lastNonRouteToolRef = useRef<CanvasTool>(activeTool === 'route' ? DEFAULT_CANVAS_TOOL : activeTool);
  const [routeEdit, setRouteEdit] = useState<CustomTravelRouteEdit | null>(null);
  const [layers, setLayers] = useState<LayerVisibility>(() => loadLayerVisibility());
  const [pendingImport, setPendingImport] = useState<{
    files: StagedImportFile[];
    unit: ImportUnit;
    preview: ImportPreviewData;
  } | null>(null);
  const [importStatus, setImportStatus] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [lastSummary, setLastSummary] = useState<OptimizationSummary | null>(null);
  const [optimizingJob, setOptimizingJob] = useState<{ label: string; partCount: number } | null>(null);
  const isOptimizingRef = useRef(false);
  const [optionsModalOpen, setOptionsModalOpen] = useState(false);
  const [propertiesModalOpen, setPropertiesModalOpen] = useState(false);
  const [statsModalOpen, setStatsModalOpen] = useState(false);
  const [canvasZoomScale, setCanvasZoomScale] = useState(0.65);
  const [fitBedTrigger, setFitBedTrigger] = useState(0);
  const canvasZoomActionsRef = useRef<{
    zoomIn: () => void;
    zoomOut: () => void;
    fitBed: () => void;
  } | null>(null);
  const optionsButtonRef = useRef<HTMLButtonElement>(null);
  const statsButtonRef = useRef<HTMLButtonElement>(null);
  const [autoRotatePortrait, setAutoRotatePortrait] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 && window.innerHeight > window.innerWidth : false,
  );
  const [isPortraitCanvas, setIsPortraitCanvas] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 640 && window.innerHeight > window.innerWidth : false,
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
      setOptionsModalOpen(false);
      setPropertiesModalOpen(false);
      setStatsModalOpen(false);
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
      typeof window.matchMedia === 'function' &&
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
    setSettings((prev) => {
      const nextPatch =
        patch.startEdge !== undefined && patch.remnantSide === undefined
          ? { ...patch, remnantSide: getDefaultRemnantSideForStartEdge(patch.startEdge) }
          : patch;
      return { ...prev, ...nextPatch };
    });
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

  const parseStagedFiles = useCallback(
    async (
      stagedFiles: StagedImportFile[],
      unit: ImportUnit,
      startingOrder: number,
    ): Promise<ImportPreviewData> => {
      const hasSvg = stagedFiles.some((f) => f.ext === 'svg');
      const hasDxf = stagedFiles.some((f) => f.ext === 'dxf');
      const [{ parseSvgToParts }, { parseDxfToParts }] = await Promise.all([
        hasSvg ? import('./core/svgParser') : Promise.resolve({ parseSvgToParts: null }),
        hasDxf ? import('./core/dxfParser') : Promise.resolve({ parseDxfToParts: null }),
      ]);

      const partsByFile: { fileName: string; parts: PartContour[] }[] = [];
      const warnings: string[] = [];
      const detectedLabels: string[] = [];
      const recognizedUnits: (ImportUnit | null)[] = [];
      let orderCursor = startingOrder;

      try {
        for (const file of stagedFiles) {
          const res =
            file.ext === 'svg'
              ? parseSvgToParts!(
                  file.text,
                  file.fileName,
                  unit,
                  settings.minCornerAngleDeg,
                  orderCursor,
                  settings.bedWidth,
                  settings.bedHeight,
                )
              : parseDxfToParts!(
                  file.text,
                  file.fileName,
                  unit,
                  settings.minCornerAngleDeg,
                  orderCursor,
                  settings.bedWidth,
                  settings.bedHeight,
                );
          partsByFile.push({ fileName: file.fileName, parts: res.parts });
          orderCursor += res.parts.length;
          detectedLabels.push(res.detectedUnit);
          recognizedUnits.push(res.recognizedUnit);
          warnings.push(...res.warnings.filter((w) => !w.includes('exceeds the')));
        }

        // Compute combined bounds of the imported file batch (stacking multi-file previews neatly)
        const placedForBounds: PartContour[] = [];
        for (const entry of partsByFile) {
          const offset =
            placedForBounds.length === 0
              ? { x: 0, y: 0 }
              : findImportPlacement(
                  entry.parts,
                  placedForBounds,
                  settings.bedWidth,
                  settings.bedHeight,
                  settings.clearanceMm,
                ) ?? {
                  x: getBoundingBox(placedForBounds.flatMap((part) => getWorldPoints(part))).maxX + settings.clearanceMm,
                  y: 0,
                };
          for (const part of entry.parts) {
            placedForBounds.push({
              ...part,
              transform: {
                ...part.transform,
                x: part.transform.x + offset.x,
                y: part.transform.y + offset.y,
              },
            });
          }
        }
        const combinedBounds = getBoundingBox(placedForBounds.flatMap((part) => getWorldPoints(part)));
        const firstRecognized = recognizedUnits[0] ?? null;
        const commonRecognized =
          firstRecognized !== null && recognizedUnits.every((u) => u === firstRecognized)
            ? firstRecognized
            : null;

        return {
          partsByFile,
          baseWidth: combinedBounds.width,
          baseHeight: combinedBounds.height,
          detectedUnitsLabel: Array.from(new Set(detectedLabels)).join(', '),
          recognizedUnit: commonRecognized,
          warnings,
          error: null,
        };
      } catch (err) {
        return {
          partsByFile: [],
          baseWidth: 0,
          baseHeight: 0,
          detectedUnitsLabel: '',
          recognizedUnit: null,
          warnings: [],
          error: err instanceof Error ? err.message : 'Failed to parse file.',
        };
      }
    },
    [settings.bedHeight, settings.bedWidth, settings.clearanceMm, settings.minCornerAngleDeg],
  );

  const handleStageImportFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;

      const staged: StagedImportFile[] = [];
      for (const file of list) {
        const ext = file.name.toLowerCase().split('.').pop() ?? '';
        if (ext !== 'svg' && ext !== 'dxf') {
          setPendingImport({
            files: [{ fileName: file.name, ext: 'svg', text: '' }],
            unit: 'auto',
            preview: {
              partsByFile: [],
              baseWidth: 0,
              baseHeight: 0,
              detectedUnitsLabel: '',
              recognizedUnit: null,
              warnings: [],
              error: `Unsupported file type ".${ext}". Please import SVG or DXF files.`,
            },
          });
          return;
        }
        staged.push({
          fileName: file.name,
          ext,
          text: await file.text(),
        });
      }

      const initialPreview = await parseStagedFiles(staged, 'auto', parts.length);
      const initialUnit: ImportUnit = initialPreview.recognizedUnit ?? 'auto';
      const preview =
        initialUnit !== 'auto' && !initialPreview.error
          ? await parseStagedFiles(staged, initialUnit, parts.length)
          : initialPreview;

      setPendingImport({
        files: staged,
        unit: initialUnit,
        preview,
      });
    },
    [parseStagedFiles, parts.length],
  );

  const handleChangePendingImportUnit = useCallback(
    async (nextUnit: ImportUnit) => {
      if (!pendingImport) return;
      const preview = await parseStagedFiles(pendingImport.files, nextUnit, parts.length);
      setPendingImport((current) =>
        current ? { ...current, unit: nextUnit, preview } : current,
      );
    },
    [parseStagedFiles, parts.length, pendingImport],
  );

  const handleConfirmImport = useCallback(
    (targetWidthMm: number, targetHeightMm: number) => {
      if (!pendingImport || pendingImport.preview.error) return;
      const { preview } = pendingImport;
      if (preview.baseWidth <= 0 || preview.baseHeight <= 0) return;

      const scaleX = targetWidthMm / preview.baseWidth;
      const scaleY = targetHeightMm / preview.baseHeight;
      const needsScale = Math.abs(scaleX - 1) > 1e-4 || Math.abs(scaleY - 1) > 1e-4;

      const addedParts: PartContour[] = [];
      const placementWarnings: string[] = [];

      for (const entry of preview.partsByFile) {
        const scaledFileParts: PartContour[] = needsScale
          ? entry.parts.map((part) => {
              const localPoints = part.localPoints.map((pt) => ({
                x: pt.x * scaleX,
                y: pt.y * scaleY,
              }));
              const localHoles = part.localHoles?.map((hole) =>
                hole.map((pt) => ({ x: pt.x * scaleX, y: pt.y * scaleY })),
              );
              const nextTransform = {
                ...part.transform,
                x: part.transform.x * scaleX,
                y: part.transform.y * scaleY,
              };
              return {
                ...part,
                localPoints,
                localHoles,
                transform: nextTransform,
                originalTransform: { ...nextTransform },
                corners: detectCorners(localPoints, settings.minCornerAngleDeg),
              };
            })
          : entry.parts;

        const placement = findImportPlacement(
          scaledFileParts,
          [...parts, ...addedParts],
          settings.bedWidth,
          settings.bedHeight,
          settings.clearanceMm,
        );
        if (!placement) {
          placementWarnings.push(
            `No free bed position was found for ${entry.fileName}; check for overlaps or resize parts.`,
          );
        }
        const offset = placement ?? { x: 0, y: 0 };
        const importGroupId = crypto.randomUUID();
        addedParts.push(
          ...scaledFileParts.map((part) => ({
            ...part,
            importGroupId,
            importFileName: entry.fileName,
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
      }

      if (addedParts.length > 0) {
        pushHistory(parts);
        setParts((prev) => [...prev, ...addedParts]);
        setSelectedPartIds([addedParts[0].id]);
        setLastSummary(null);
        resetSimulation();
        setFitBedTrigger((n) => n + 1);
        setActiveView('workspace');
        setImportStatus(
          placementWarnings.length > 0
            ? { kind: 'error', message: placementWarnings.join(' ') }
            : null,
        );
      }
      setPendingImport(null);
    },
    [
      parts,
      pendingImport,
      pushHistory,
      resetSimulation,
      settings.bedHeight,
      settings.bedWidth,
      settings.clearanceMm,
      settings.minCornerAngleDeg,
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
    if (undoStack.length === 0) return;
    const previousParts = undoStack[undoStack.length - 1];
    setRedoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), cloneParts(parts)]);
    setParts(previousParts);
    setUndoStack(undoStack.slice(0, -1));
  }, [parts, undoStack]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const nextParts = redoStack[redoStack.length - 1];
    setUndoStack((prev) => [...prev.slice(-(MAX_HISTORY - 1)), cloneParts(parts)]);
    setParts(nextParts);
    setRedoStack(redoStack.slice(0, -1));
  }, [parts, redoStack]);

  const handleSelectPart = useCallback(
    (partId: string | null) => {
      if (!partId) {
        setSelectedPartIds([]);
        return;
      }
      setSelectedPartIds(getTargetSelectionIds(parts, partId));
    },
    [parts],
  );

  const handleToggleSelectPart = useCallback(
    (partId: string, expandGroup = true) => {
      setSelectedPartIds((prev) => toggleSelectionTarget(parts, prev, partId, expandGroup));
    },
    [parts],
  );

  const handleSelectPartIds = useCallback((ids: string[]) => {
    setSelectedPartIds(Array.from(new Set(ids)));
  }, []);

  const handleOpenProperties = useCallback(
    (partId?: string) => {
      if (partId) {
        const keepMulti =
          validSelectedPartIds.length > 1 && validSelectedPartIds.includes(partId);
        if (!keepMulti) {
          setSelectedPartIds(getTargetSelectionIds(parts, partId));
        }
      }
      setPropertiesModalOpen(true);
    },
    [parts, validSelectedPartIds],
  );

  const handleToggleMultiSelectMode = useCallback(() => {
    setMultiSelectMode((prev) => {
      const next = !prev;
      if (next && activeTool !== 'select') {
        setActiveTool('select');
      }
      return next;
    });
  }, [activeTool]);

  const prevSelectedCountRef = useRef(0);
  useEffect(() => {
    const count = validSelectedPartIds.length;
    if (count > 1 && count > prevSelectedCountRef.current) {
      setMultiSelectMode(true);
    } else if (count === 0 && prevSelectedCountRef.current > 0) {
      setMultiSelectMode(false);
    }
    prevSelectedCountRef.current = count;
  }, [validSelectedPartIds.length]);

  const handleGroupSelected = useCallback(() => {
    const grouped = groupSelectedParts(parts, validSelectedPartIds);
    if (!grouped) return;
    pushHistory(parts);
    setParts(grouped.parts);
  }, [parts, pushHistory, validSelectedPartIds]);

  const handleUngroupSelected = useCallback(() => {
    const hasGrouped = validSelectedPartIds.some((id) =>
      parts.find((p) => p.id === id)?.groupId,
    );
    if (!hasGrouped) return;
    pushHistory(parts);
    setParts(ungroupSelectedParts(parts, validSelectedPartIds));
  }, [parts, pushHistory, validSelectedPartIds]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (optimizingJob) return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable ||
          event.target.closest('input, textarea, select, [contenteditable="true"]'))
      ) {
        return;
      }

      if (
        event.key === 'Escape' &&
        !pendingImport &&
        !propertiesModalOpen &&
        activeView === 'workspace'
      ) {
        if (multiSelectMode) {
          setMultiSelectMode(false);
          return;
        }
        if (validSelectedPartIds.length > 0 && !routeEdit) {
          setSelectedPartIds([]);
          return;
        }
      }

      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
      } else if (key === 'y') {
        event.preventDefault();
        handleRedo();
      } else if (key === 'g' && activeView === 'workspace') {
        event.preventDefault();
        if (event.shiftKey) handleUngroupSelected();
        else handleGroupSelected();
      } else if (key === 'a' && activeView === 'workspace') {
        if (parts.length === 0) return;
        event.preventDefault();
        setSelectedPartIds(parts.map((p) => p.id));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    activeView,
    handleGroupSelected,
    handleRedo,
    handleUndo,
    handleUngroupSelected,
    multiSelectMode,
    optimizingJob,
    parts,
    pendingImport,
    propertiesModalOpen,
    routeEdit,
    validSelectedPartIds.length,
  ]);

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

  const handleBatchUpdatePartTransforms = useCallback(
    (updates: Record<string, Partial<PartContour['transform']>>) => {
      setParts((prev) =>
        prev.map((p) => {
          const patch = updates[p.id];
          return patch ? { ...p, transform: { ...p.transform, ...patch } } : p;
        }),
      );
    },
    [],
  );

  const handleTranslateSelectedParts = useCallback(
    (dx: number, dy: number, recordHistory = false) => {
      if (validSelectedPartIds.length === 0) return;
      if (recordHistory) pushHistory(parts);
      setParts((prev) => translateSelectedParts(prev, validSelectedPartIds, dx, dy));
    },
    [parts, pushHistory, validSelectedPartIds],
  );

  const handleRotateSelectedAroundCenter = useCallback(
    (deltaDeg: number, recordHistory = true) => {
      if (validSelectedPartIds.length === 0 || Math.abs(deltaDeg) < 1e-6) return;
      const bounds = getSelectionBounds(parts, validSelectedPartIds);
      if (!bounds) return;
      if (recordHistory) pushHistory(parts);
      setParts((prev) =>
        rotateSelectedPartsAroundCenter(prev, validSelectedPartIds, bounds.center, deltaDeg),
      );
    },
    [parts, pushHistory, validSelectedPartIds],
  );

  const handleFlipSelectedAroundCenter = useCallback(
    (axis: 'x' | 'y') => {
      if (validSelectedPartIds.length === 0) return;
      const bounds = getSelectionBounds(parts, validSelectedPartIds);
      if (!bounds) return;
      pushHistory(parts);
      setParts((prev) =>
        flipSelectedPartsAroundCenter(prev, validSelectedPartIds, bounds.center, axis),
      );
    },
    [parts, pushHistory, validSelectedPartIds],
  );

  const handleResizeAssembly = useCallback(
    (targetWidth: number, targetHeight: number) => {
      if (validSelectedPartIds.length === 0) return;
      const result = scaleSelectedPartsAroundCenter(
        parts,
        validSelectedPartIds,
        targetWidth,
        targetHeight,
        settings.minCornerAngleDeg,
        settings.bedWidth,
        settings.bedHeight,
      );
      if (!result.parts) {
        if (result.error) {
          setImportStatus({ kind: 'error', message: result.error });
        }
        return;
      }
      pushHistory(parts);
      setParts(result.parts);
      setImportStatus(null);
    },
    [
      parts,
      pushHistory,
      settings.bedHeight,
      settings.bedWidth,
      settings.minCornerAngleDeg,
      validSelectedPartIds,
    ],
  );

  const handleLockSelectedParts = useCallback(
    (locked: boolean) => {
      if (validSelectedPartIds.length === 0) return;
      const selSet = new Set(validSelectedPartIds);
      setParts((prev) => prev.map((p) => (selSet.has(p.id) ? { ...p, locked } : p)));
    },
    [validSelectedPartIds],
  );

  const handleResetSelectedTransforms = useCallback(() => {
    if (validSelectedPartIds.length === 0) return;
    const selSet = new Set(validSelectedPartIds);
    pushHistory(parts);
    setParts((prev) =>
      prev.map((p) =>
        selSet.has(p.id)
          ? {
              ...p,
              transform: { ...p.originalTransform },
              pinnedEntryCornerIndex: null,
              pinnedExitCornerIndex: null,
            }
          : p,
      ),
    );
  }, [parts, pushHistory, validSelectedPartIds]);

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
        groupId: undefined,
        groupName: undefined,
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
      setSelectedPartIds([copies[0].id]);
    },
    [parts, settings.bedWidth, settings.bedHeight, pushHistory],
  );

  const handleDuplicateSelectedParts = useCallback(() => {
    if (validSelectedPartIds.length === 0) return;
    if (validSelectedPartIds.length === 1) {
      handleDuplicatePart(validSelectedPartIds[0], 1);
      return;
    }
    const selSet = new Set(validSelectedPartIds);
    const sourceParts = parts.filter((p) => selSet.has(p.id));
    if (sourceParts.length === 0) return;

    const bounds = getSelectionBounds(parts, validSelectedPartIds);
    const dx = bounds ? Math.min(40, Math.max(0, settings.bedWidth - bounds.maxX)) : 40;
    const dy = bounds ? Math.min(30, Math.max(0, settings.bedHeight - bounds.maxY)) : 30;
    const groupInfo = getCommonGroupInfo(parts, validSelectedPartIds);
    const copyGroupId = groupInfo.groupId
      ? `grp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      : undefined;
    const copyGroupName = copyGroupId ? nextGroupName(parts) : undefined;
    const stamp = Date.now();
    const copies: PartContour[] = sourceParts.map((orig, idx) => ({
      ...orig,
      id: `${orig.id}_copy_${stamp}_${idx}`,
      name: `${orig.name} copy`,
      groupId: copyGroupId,
      groupName: copyGroupName,
      order: parts.length + idx,
      locked: false,
      customTravelRoutes: undefined,
      transform: {
        ...orig.transform,
        x: orig.transform.x + dx,
        y: orig.transform.y + dy,
      },
      originalTransform: { ...orig.transform },
    }));

    pushHistory(parts);
    setParts((prev) => [...prev, ...copies]);
    setSelectedPartIds(copies.map((c) => c.id));
  }, [
    handleDuplicatePart,
    parts,
    pushHistory,
    settings.bedHeight,
    settings.bedWidth,
    validSelectedPartIds,
  ]);

  const handleDeletePart = useCallback(
    (partId: string) => {
      pushHistory(parts);
      setParts((prev) => {
        const remaining = prev
          .filter((p) => p.id !== partId)
          .sort((a, b) => a.order - b.order);
        const groupCounts = new Map<string, number>();
        for (const p of remaining) {
          if (p.groupId) groupCounts.set(p.groupId, (groupCounts.get(p.groupId) ?? 0) + 1);
        }
        return remaining.map((p, idx) => {
          const routes = { ...p.customTravelRoutes };
          delete routes[partId];
          const dissolveGroup = p.groupId && (groupCounts.get(p.groupId) ?? 0) < 2;
          return {
            ...p,
            order: idx,
            ...(dissolveGroup ? { groupId: undefined, groupName: undefined } : {}),
            customTravelRoutes: Object.keys(routes).length > 0 ? routes : undefined,
          };
        });
      });
      if (routeEdit?.fromPartId === partId || routeEdit?.toPartId === partId) {
        setRouteEdit(null);
        setActiveTool(lastNonRouteToolRef.current);
      }
      setSelectedPartIds((prev) => prev.filter((id) => id !== partId));
    },
    [parts, routeEdit, pushHistory],
  );

  const handleDeleteSelectedParts = useCallback(() => {
    if (validSelectedPartIds.length === 0) return;
    const delSet = new Set(validSelectedPartIds);
    pushHistory(parts);
    setParts((prev) => {
      const remaining = prev
        .filter((p) => !delSet.has(p.id))
        .sort((a, b) => a.order - b.order);
      const groupCounts = new Map<string, number>();
      for (const p of remaining) {
        if (p.groupId) groupCounts.set(p.groupId, (groupCounts.get(p.groupId) ?? 0) + 1);
      }
      return remaining.map((p, idx) => {
        const routes = { ...p.customTravelRoutes };
        for (const id of delSet) delete routes[id];
        const dissolveGroup = p.groupId && (groupCounts.get(p.groupId) ?? 0) < 2;
        return {
          ...p,
          order: idx,
          ...(dissolveGroup ? { groupId: undefined, groupName: undefined } : {}),
          customTravelRoutes: Object.keys(routes).length > 0 ? routes : undefined,
        };
      });
    });
    if (routeEdit && (delSet.has(routeEdit.fromPartId) || delSet.has(routeEdit.toPartId))) {
      setRouteEdit(null);
      setActiveTool(lastNonRouteToolRef.current);
    }
    setSelectedPartIds([]);
    setMultiSelectMode(false);
  }, [parts, pushHistory, routeEdit, validSelectedPartIds]);

  const handleClearAll = useCallback(() => {
    if (parts.length === 0) return;
    pushHistory(parts);
    setParts([]);
    setRouteEdit(null);
    setActiveTool((prev) => (prev === 'route' ? lastNonRouteToolRef.current : prev));
    setSelectedPartIds([]);
    setMultiSelectMode(false);
    setOptionsModalOpen(false);
    setPropertiesModalOpen(false);
    setStatsModalOpen(false);
    setLastSummary(null);
    resetSimulation();
    setImportStatus({ kind: 'ok', message: 'Cleared bed for new file. Press Undo (Ctrl+Z) to restore.' });
  }, [parts, pushHistory, resetSimulation]);

  const handleLoadSample = useCallback(
    async (sample: SampleSet, shouldOptimize: boolean) => {
      if (isOptimizingRef.current) return;
      resetSimulation();
      setRouteEdit(null);
      setOptionsModalOpen(false);
      setPropertiesModalOpen(false);
      setStatsModalOpen(false);
      setActiveTool((prev) => (prev === 'route' ? lastNonRouteToolRef.current : prev));
      const prevParts = cloneParts(parts);
      const loaded = sample.buildParts(settings.minCornerAngleDeg);

      if (!shouldOptimize) {
        pushHistory(prevParts);
        setParts(loaded);
        setLastSummary(null);
        setSelectedPartIds([]);
        setMultiSelectMode(false);
        resetSimulation();
        setFitBedTrigger((n) => n + 1);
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
        setSelectedPartIds([]);
        setMultiSelectMode(false);
        resetSimulation();
        setFitBedTrigger((n) => n + 1);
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

  const handleCloseOptions = useCallback(() => {
    setOptionsModalOpen(false);
    requestAnimationFrame(() => optionsButtonRef.current?.focus());
  }, []);

  const handleCloseStats = useCallback(() => {
    setStatsModalOpen(false);
    requestAnimationFrame(() => statsButtonRef.current?.focus());
  }, []);

  return (
    <div className="h-[100dvh] w-full flex flex-col overflow-hidden bg-slate-50 text-slate-900">
      <TopBar
        activeView={activeView}
        onChangeView={handleChangeView}
        activeTool={activeTool}
        snapEnabled={settings.snapEnabled}
        gridSnapMm={settings.gridSnapMm}
        gridSnapAlign={settings.gridSnapAlign}
        layers={layers}
        onChangeTool={setActiveTool}
        onToggleSnap={() => handleUpdateSettings({ snapEnabled: !settings.snapEnabled })}
        onUpdateGridSnap={handleUpdateSettings}
        onToggleLayer={handleToggleLayer}
        parts={parts}
        selectedPartIds={validSelectedPartIds}
        multiSelectMode={multiSelectMode}
        toolpath={toolpath}
        routeEdit={routeEdit}
        canUndo={undoStack.length > 0}
        canRedo={redoStack.length > 0}
        isOptimizing={optimizingJob !== null}
        onNewFile={handleClearAll}
        onImportFiles={(files) => {
          void handleStageImportFiles(files);
        }}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onSelectPart={handleSelectPart}
        onToggleSelectPart={(id) => handleToggleSelectPart(id, true)}
        onSelectAllParts={() => handleSelectPartIds(parts.map((p) => p.id))}
        onToggleMultiSelectMode={handleToggleMultiSelectMode}
        onSetMultiSelectMode={setMultiSelectMode}
        onGroupSelected={handleGroupSelected}
        onUngroupSelected={handleUngroupSelected}
        onLockSelected={handleLockSelectedParts}
        onDuplicateSelected={handleDuplicateSelectedParts}
        onDeleteSelected={handleDeleteSelectedParts}
        onMoveOrder={handleMoveOrder}
        onEditTravelRoute={handleEditTravelRoute}
        onToggleLock={handleToggleLock}
        onDeletePart={handleDeletePart}
        onQuickExport={() => handleChangeView('export')}
        optionsOpen={optionsModalOpen}
        onToggleOptions={() => setOptionsModalOpen((open) => !open)}
        propertiesOpen={propertiesModalOpen}
        onOpenProperties={handleOpenProperties}
        optionsButtonRef={optionsButtonRef}
      />

      {activeView === 'workspace' && (
        <main className="relative flex-1 min-h-0 flex overflow-hidden">

          <div className="relative flex-1 min-w-0 flex flex-col overflow-hidden">
            {importStatus?.kind === 'error' && (
              <div
                role="alert"
                className="absolute top-3 left-1/2 -translate-x-1/2 z-20 max-w-md w-[calc(100%-2rem)] flex items-start gap-2 px-3 py-2 bg-red-50 border border-red-200 text-red-800 text-xs rounded-md shadow-md"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span className="flex-1 leading-snug">{importStatus.message}</span>
                <button
                  type="button"
                  onClick={() => setImportStatus(null)}
                  aria-label="Dismiss notice"
                  className="p-0.5 text-red-600 hover:text-red-900 rounded"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
            <DraftingCanvas
              parts={parts}
              selectedPartIds={validSelectedPartIds}
              multiSelectMode={multiSelectMode}
              settings={settings}
              toolpath={toolpath}
              validation={validation}
              activeTool={activeTool}
              layers={layers}
              simulationDistMm={progressDistMm}
              isSimulating={isPlaying}
              onChangeTool={setActiveTool}
              onSelectPart={handleSelectPart}
              onToggleSelectPart={(id) => handleToggleSelectPart(id, true)}
              onSelectPartIds={handleSelectPartIds}
              onSetMultiSelectMode={setMultiSelectMode}
              onBatchUpdatePartTransforms={handleBatchUpdatePartTransforms}
              onUpdatePartTransform={(id, patch) => handleUpdatePartTransform(id, patch, false)}
              onBeginDragHistory={handleBeginDragHistory}
              onPinCorner={handlePinCorner}
              routeEdit={routeEdit}
              onAddRouteWaypoint={handleAddTravelWaypoint}
              onRemoveLastRouteWaypoint={handleRemoveLastTravelWaypoint}
              onFinishTravelRoute={handleFinishTravelRoute}
              zoomActionsRef={canvasZoomActionsRef}
              fitBedTrigger={fitBedTrigger}
              onZoomScaleChange={setCanvasZoomScale}
              autoRotatePortrait={autoRotatePortrait}
              onIsPortraitChange={setIsPortraitCanvas}
              onToggleSnap={() => handleUpdateSettings({ snapEnabled: !settings.snapEnabled })}
            />
            <SimulationBar
              toolpath={toolpath}
              isPlaying={isPlaying}
              progressDistMm={progressDistMm}
              speedMultiplier={speedMultiplier}
              canOptimize={parts.length > 0 && !routeEdit}
              isOptimizing={optimizingJob !== null}
              zoomScale={canvasZoomScale}
              hasValidationIssues={parts.length > 0 && !validation.isValid}
              hasRemnantWarning={
                parts.length > 0 && settings.minRemnantWidthMm > 0 && !toolpath.remnantMeetsMinWidth
              }
              statsOpen={statsModalOpen}
              statsButtonRef={statsButtonRef}
              autoRotatePortrait={autoRotatePortrait}
              onToggleRotatePortrait={handleToggleRotatePortrait}
              onOpenStats={() => setStatsModalOpen(true)}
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

      {optionsModalOpen && (
        <Suspense fallback={null}>
          <OptionsModal
            parts={parts}
            settings={settings}
            toolpath={toolpath}
            validation={validation}
            onUpdateSettings={handleUpdateSettings}
            onClose={handleCloseOptions}
          />
        </Suspense>
      )}

      {statsModalOpen && (
        <Suspense fallback={null}>
          <PathStatsModal
            parts={parts}
            settings={settings}
            toolpath={toolpath}
            validation={validation}
            lastSummary={lastSummary}
            progressDistMm={progressDistMm}
            currentPoint={simSample.point}
            currentKind={simSample.kind}
            onClose={handleCloseStats}
          />
        </Suspense>
      )}

      {propertiesModalOpen && (
        <Suspense fallback={null}>
          <PropertiesModal
            parts={parts}
            selectedPartIds={validSelectedPartIds}
            settings={settings}
            toolpath={toolpath}
            onSelectPart={(id) => handleSelectPart(id)}
            onUpdatePartTransform={handleUpdatePartTransform}
            onResizePart={handleResizePart}
            onResetPartTransform={handleResetPartTransform}
            onDuplicatePart={handleDuplicatePart}
            onClearPin={(id) => handleSetPinnedCorner(id, null)}
            onSetPinnedCorner={handleSetPinnedCorner}
            onSetPinnedExitCorner={(id, index) => handleSetPinnedCorner(id, index, true)}
            onGroupSelected={handleGroupSelected}
            onUngroupSelected={handleUngroupSelected}
            onTranslateSelected={handleTranslateSelectedParts}
            onRotateSelectedAroundCenter={handleRotateSelectedAroundCenter}
            onFlipSelectedAroundCenter={handleFlipSelectedAroundCenter}
            onResizeAssembly={handleResizeAssembly}
            onLockSelected={handleLockSelectedParts}
            onResetSelectedTransforms={handleResetSelectedTransforms}
            onDuplicateSelected={handleDuplicateSelectedParts}
            onDeleteSelected={handleDeleteSelectedParts}
            onClose={() => setPropertiesModalOpen(false)}
          />
        </Suspense>
      )}

      {pendingImport && (
        <Suspense fallback={null}>
          <ImportFileModal
            files={pendingImport.files}
            unit={pendingImport.unit}
            preview={pendingImport.preview}
            bedWidth={settings.bedWidth}
            bedHeight={settings.bedHeight}
            onChangeUnit={(nextUnit) => {
              void handleChangePendingImportUnit(nextUnit);
            }}
            onCancel={() => setPendingImport(null)}
            onConfirm={handleConfirmImport}
          />
        </Suspense>
      )}
    </div>
  );
}
