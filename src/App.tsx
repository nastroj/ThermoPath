import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_LAYERS,
  type AppView,
  type CanvasTool,
  type ImportUnit,
  type LayerVisibility,
  type MachineSettings,
  type OptimizationSummary,
  type PartContour,
  type SampleSet,
  type SegmentKind,
} from './types/cad';
import { detectCorners, samplePointAtDistance } from './core/geometry';
import { parseSvgToParts } from './core/svgParser';
import { parseDxfToParts } from './core/dxfParser';
import {
  computeToolpath,
  validateLayoutAndToolpath,
} from './core/optimizer';
import { runOptimizeAsync } from './core/runOptimizeAsync';
import { SAMPLE_SETS } from './core/samples';
import { loadMachineSettings, saveMachineSettings } from './core/storage';
import { TopBar } from './components/TopBar';
import { DraftingCanvas } from './components/DraftingCanvas';
import { SimulationBar } from './components/SimulationBar';
import { InspectorPanel } from './components/InspectorPanel';
import { ExportView } from './components/ExportView';
import { SamplesView } from './components/SamplesView';
import { OptimizeProgressModal } from './components/OptimizeProgressModal';

const MAX_HISTORY = 30;

function cloneParts(parts: PartContour[]): PartContour[] {
  return parts.map((p) => ({
    ...p,
    transform: { ...p.transform },
    originalTransform: { ...p.originalTransform },
    localPoints: p.localPoints,
    localHoles: p.localHoles,
    corners: p.corners,
  }));
}

export default function App() {
  const [settings, setSettings] = useState<MachineSettings>(() => loadMachineSettings());
  const [parts, setParts] = useState<PartContour[]>(() =>
    SAMPLE_SETS[0].buildParts(loadMachineSettings().minCornerAngleDeg),
  );
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<AppView>('workspace');
  const [activeTool, setActiveTool] = useState<CanvasTool>('select');
  const [layers, setLayers] = useState<LayerVisibility>(DEFAULT_LAYERS);
  const [importUnit, setImportUnit] = useState<ImportUnit>('auto');
  const [importStatus, setImportStatus] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [lastSummary, setLastSummary] = useState<OptimizationSummary | null>(null);
  const [optimizingJob, setOptimizingJob] = useState<{ label: string; partCount: number } | null>(null);
  const isOptimizingRef = useRef(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );

  // Undo / Redo stacks
  const [undoStack, setUndoStack] = useState<PartContour[][]>([]);
  const [redoStack, setRedoStack] = useState<PartContour[][]>([]);

  // Simulation playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [progressDistMm, setProgressDistMm] = useState(0);
  const [speedMultiplier, setSpeedMultiplier] = useState(4);
  const lastFrameRef = useRef<number | null>(null);

  // Persist settings locally
  useEffect(() => {
    saveMachineSettings(settings);
  }, [settings]);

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
    if (progressDistMm > toolpath.totalLengthMm) {
      setProgressDistMm(toolpath.totalLengthMm);
    }
  }, [toolpath.totalLengthMm, progressDistMm]);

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
      setProgressDistMm(toolpath.totalLengthMm);
      setIsPlaying(false);
      return;
    }

    let rafId = 0;
    const step = (now: number) => {
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const dtSec = Math.min(0.1, (now - lastFrameRef.current) / 1000);
      lastFrameRef.current = now;

      setProgressDistMm((prev) => {
        const next = prev + settings.feedRateMmPerSec * speedMultiplier * dtSec * 3.2;
        if (next >= toolpath.totalLengthMm) {
          setIsPlaying(false);
          return toolpath.totalLengthMm;
        }
        return next;
      });
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, toolpath.totalLengthMm, settings.feedRateMmPerSec, speedMultiplier]);

  // Live interpolated simulation coordinate & segment kind
  const simSample = useMemo(() => {
    const sample = samplePointAtDistance(
      toolpath.polyline,
      toolpath.cumulativeDist,
      progressDistMm,
    );
    let kind: SegmentKind | null = null;
    if (toolpath.segments.length > 0) {
      const seg =
        toolpath.segments.find(
          (s) => progressDistMm >= s.startDistMm && progressDistMm <= s.endDistMm + 0.01,
        ) ?? toolpath.segments[toolpath.segments.length - 1];
      kind = seg.kind;
    }
    return { point: sample.point, kind };
  }, [toolpath, progressDistMm]);

  const handleUpdateSettings = useCallback((patch: Partial<MachineSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      if (
        patch.minCornerAngleDeg !== undefined &&
        patch.minCornerAngleDeg !== prev.minCornerAngleDeg
      ) {
        const angle = patch.minCornerAngleDeg;
        setParts((currParts) =>
          currParts.map((p) => ({
            ...p,
            corners: detectCorners(p.localPoints, angle),
          })),
        );
      }
      return next;
    });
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

          addedParts.push(...res.parts);
          orderCursor += res.parts.length;
          unitNotes.push(res.detectedUnit);
          warnings.push(...res.warnings);
        }

        if (addedParts.length > 0) {
          pushHistory(parts);
          setParts((prev) => [...prev, ...addedParts]);
          setSelectedPartId(addedParts[0].id);
          setLastSummary(null);
          setProgressDistMm(0);
          setIsPlaying(false);
          const uniqueUnits = Array.from(new Set(unitNotes)).join(', ');
          const msg =
            warnings.length > 0
              ? `Imported ${addedParts.length} contour(s) [${uniqueUnits}]. ${warnings[0]}`
              : `Imported ${addedParts.length} contour(s) [${uniqueUnits}].`;
          setImportStatus({ kind: warnings.length > 0 ? 'error' : 'ok', message: msg });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to parse file.';
        setImportStatus({ kind: 'error', message });
      }
    },
    [parts, importUnit, settings.minCornerAngleDeg, settings.bedWidth, settings.bedHeight, pushHistory],
  );

  const handleOptimize = useCallback(async () => {
    if (parts.length === 0 || isOptimizingRef.current) return;
    isOptimizingRef.current = true;
    const prevParts = cloneParts(parts);
    const activeSettings = settings;
    setOptimizingJob({
      label:
        activeSettings.cutStrategy === 'split_pass'
          ? 'Shortest path mode'
          : 'Part quality mode',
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
      setProgressDistMm(0);
      setIsPlaying(false);
      setImportStatus(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Path optimization failed.';
      setImportStatus({ kind: 'error', message });
    } finally {
      isOptimizingRef.current = false;
      setOptimizingJob(null);
    }
  }, [parts, settings, pushHistory]);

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
    (partId: string, cornerIndex: number | null) => {
      pushHistory(parts);
      setParts((prev) =>
        prev.map((p) => (p.id === partId ? { ...p, pinnedEntryCornerIndex: cornerIndex } : p)),
      );
    },
    [parts, pushHistory],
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
    (partId: string) => {
      const orig = parts.find((p) => p.id === partId);
      if (!orig) return;
      pushHistory(parts);
      const copy: PartContour = {
        ...orig,
        id: `${orig.id}_copy_${Date.now()}`,
        name: `${orig.name} copy`,
        order: parts.length,
        locked: false,
        transform: {
          ...orig.transform,
          x: Math.min(settings.bedWidth - 40, orig.transform.x + 40),
          y: Math.min(settings.bedHeight - 40, orig.transform.y + 30),
        },
        originalTransform: { ...orig.transform },
      };
      setParts((prev) => [...prev, copy]);
      setSelectedPartId(copy.id);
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
          .map((p, idx) => ({ ...p, order: idx })),
      );
      if (selectedPartId === partId) setSelectedPartId(null);
    },
    [parts, selectedPartId, pushHistory],
  );

  const handleClearAll = useCallback(() => {
    if (parts.length === 0) return;
    pushHistory(parts);
    setParts([]);
    setSelectedPartId(null);
    setLastSummary(null);
    setProgressDistMm(0);
    setIsPlaying(false);
    setImportStatus(null);
  }, [parts, pushHistory]);

  const handleLoadSample = useCallback(
    async (sample: SampleSet, shouldOptimize: boolean) => {
      if (isOptimizingRef.current) return;
      const prevParts = cloneParts(parts);
      const loaded = sample.buildParts(settings.minCornerAngleDeg);

      if (!shouldOptimize) {
        pushHistory(prevParts);
        setParts(loaded);
        setLastSummary(null);
        setSelectedPartId(null);
        setProgressDistMm(0);
        setIsPlaying(false);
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
        setProgressDistMm(0);
        setIsPlaying(false);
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
    [parts, settings, pushHistory],
  );

  const handleTogglePlay = useCallback(() => {
    setIsPlaying((prev) => {
      if (!prev && progressDistMm >= toolpath.totalLengthMm - 0.5) {
        setProgressDistMm(0);
      }
      return !prev;
    });
  }, [progressDistMm, toolpath.totalLengthMm]);

  const handleRestartSim = useCallback(() => {
    setIsPlaying(false);
    setProgressDistMm(0);
  }, []);

  return (
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-slate-50 text-slate-900">
      <TopBar
        activeView={activeView}
        onChangeView={setActiveView}
        hasParts={parts.length > 0}
        onQuickExport={() => setActiveView('export')}
      />

      {activeView === 'workspace' && (
        <main className="relative flex-1 min-h-0 flex overflow-hidden">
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
              isSidebarOpen={sidebarOpen}
              onToggleSidebar={() => setSidebarOpen((open) => !open)}
              onChangeTool={setActiveTool}
              onToggleSnap={() => handleUpdateSettings({ snapEnabled: !settings.snapEnabled })}
              onToggleLayer={handleToggleLayer}
              onSelectPart={setSelectedPartId}
              onUpdatePartTransform={(id, patch) => handleUpdatePartTransform(id, patch, false)}
              onBeginDragHistory={handleBeginDragHistory}
              onPinCorner={handlePinCorner}
            />
            <SimulationBar
              toolpath={toolpath}
              isPlaying={isPlaying}
              progressDistMm={progressDistMm}
              speedMultiplier={speedMultiplier}
              currentPoint={simSample.point}
              currentKind={simSample.kind}
              onTogglePlay={handleTogglePlay}
              onRestart={handleRestartSim}
              onScrub={(d) => {
                setIsPlaying(false);
                setProgressDistMm(d);
              }}
              onChangeSpeed={setSpeedMultiplier}
            />
          </div>

          {sidebarOpen && (
            <>
              <div
                onClick={() => setSidebarOpen(false)}
                aria-hidden="true"
                className="fixed inset-0 z-30 bg-slate-900/25 lg:hidden"
              />
              <InspectorPanel
                parts={parts}
                selectedPartId={selectedPartId}
                settings={settings}
                toolpath={toolpath}
                validation={validation}
                lastSummary={lastSummary}
                importUnit={importUnit}
                importStatus={importStatus}
                canUndo={undoStack.length > 0}
                canRedo={redoStack.length > 0}
                isOptimizing={optimizingJob !== null}
                onChangeImportUnit={setImportUnit}
                onImportFiles={handleImportFiles}
                onClearAll={handleClearAll}
                onUpdateSettings={handleUpdateSettings}
                onOptimize={handleOptimize}
                onUndo={handleUndo}
                onRedo={handleRedo}
                onSelectPart={setSelectedPartId}
                onMoveOrder={handleMoveOrder}
                onToggleLock={handleToggleLock}
                onDuplicatePart={handleDuplicatePart}
                onDeletePart={handleDeletePart}
                onUpdatePartTransform={handleUpdatePartTransform}
                onResetPartTransform={handleResetPartTransform}
                onClearPin={(id) => handleSetPinnedCorner(id, null)}
                onSetPinnedCorner={handleSetPinnedCorner}
                onClose={() => setSidebarOpen(false)}
              />
            </>
          )}
        </main>
      )}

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
        />
      )}

      <OptimizeProgressModal
        open={optimizingJob !== null}
        label={optimizingJob?.label ?? ''}
        partCount={optimizingJob?.partCount ?? 0}
      />
    </div>
  );
}
