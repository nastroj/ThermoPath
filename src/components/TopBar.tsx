import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Crosshair,
  Download,
  FilePlus2,
  Hand,
  HelpCircle,
  Layers,
  ListOrdered,
  Lock,
  Magnet,
  Maximize2,
  MousePointer2,
  Redo2,
  Route,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AppView,
  CanvasTool,
  ComputedToolpath,
  CustomTravelRouteEdit,
  LayerVisibility,
  PartContour,
} from '../types/cad';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
  activeTool: CanvasTool;
  snapEnabled: boolean;
  gridSnapMm: number;
  layers: LayerVisibility;
  onChangeTool: (tool: CanvasTool) => void;
  onToggleSnap: () => void;
  onToggleLayer: (key: keyof LayerVisibility) => void;
  zoomScale: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitBed: () => void;
  parts: PartContour[];
  selectedPartId: string | null;
  toolpath: ComputedToolpath;
  routeEdit: CustomTravelRouteEdit | null;
  canUndo: boolean;
  canRedo: boolean;
  isOptimizing?: boolean;
  onNewFile: () => void;
  onImportFiles: (files: FileList | File[]) => void;
  onOptimize: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelectPart: (partId: string) => void;
  onMoveOrder: (partId: string, dir: -1 | 1) => void;
  onEditTravelRoute: (fromPartId: string, toPartId: string) => void;
  onToggleLock: (partId: string) => void;
  onDeletePart: (partId: string) => void;
  onQuickExport: () => void;
}

const NAV_ITEMS: { id: AppView; label: string }[] = [
  { id: 'workspace', label: 'Workspace' },
  { id: 'export', label: 'Export' },
  { id: 'samples', label: 'Samples' },
];

const LAYER_ITEMS: { key: keyof LayerVisibility; label: string }[] = [
  { key: 'parts', label: 'Parts Geometry' },
  { key: 'bridges', label: 'Toolpath & Bridges' },
  { key: 'corners', label: 'Corner Markers' },
  { key: 'centerOfGravity', label: 'Center of Gravity' },
  { key: 'directionArrows', label: 'Direction Arrows' },
  { key: 'ghostOriginal', label: 'Original Position' },
  { key: 'labels', label: 'Cut Order Index' },
];

const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: 'V', desc: 'Select & move tool' },
  { keys: 'C', desc: 'Pick entry corner tool' },
  { keys: 'H / Space', desc: 'Pan canvas' },
  { keys: 'F', desc: 'Fit bed to viewport' },
  { keys: 'Arrow keys', desc: 'Nudge selected part (Shift: 10×)' },
  { keys: 'Ctrl / ⌘ + Z', desc: 'Undo' },
  { keys: 'Ctrl / ⌘ + Shift + Z', desc: 'Redo' },
  { keys: 'Esc', desc: 'Close dialog or popover' },
];

export function TopBar({
  activeView,
  onChangeView,
  activeTool,
  snapEnabled,
  gridSnapMm,
  layers,
  onChangeTool,
  onToggleSnap,
  onToggleLayer,
  zoomScale,
  onZoomIn,
  onZoomOut,
  onFitBed,
  parts,
  selectedPartId,
  toolpath,
  routeEdit,
  canUndo,
  canRedo,
  isOptimizing = false,
  onNewFile,
  onImportFiles,
  onOptimize,
  onUndo,
  onRedo,
  onSelectPart,
  onMoveOrder,
  onEditTravelRoute,
  onToggleLock,
  onDeletePart,
  onQuickExport,
}: TopBarProps) {
  const [sequenceOpen, setSequenceOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [confirmingNewFile, setConfirmingNewFile] = useState(false);
  const [popoverTopPx, setPopoverTopPx] = useState(128);
  const headerRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const layersPopoverRef = useRef<HTMLDivElement>(null);
  const shortcutsPopoverRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const measure = () => {
      setPopoverTopPx(Math.ceil(el.getBoundingClientRect().bottom) + 4);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [activeView, confirmingNewFile]);

  useEffect(() => {
    if (!sequenceOpen && !layersOpen && !shortcutsOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (sequenceOpen && popoverRef.current && !popoverRef.current.contains(target)) {
        setSequenceOpen(false);
      }
      if (layersOpen && layersPopoverRef.current && !layersPopoverRef.current.contains(target)) {
        setLayersOpen(false);
      }
      if (
        shortcutsOpen &&
        shortcutsPopoverRef.current &&
        !shortcutsPopoverRef.current.contains(target)
      ) {
        setShortcutsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSequenceOpen(false);
        setLayersOpen(false);
        setShortcutsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sequenceOpen, layersOpen, shortcutsOpen]);

  useEffect(() => {
    if (!confirmingNewFile) return;
    const timer = window.setTimeout(() => setConfirmingNewFile(false), 5000);
    return () => window.clearTimeout(timer);
  }, [confirmingNewFile]);

  useEffect(() => {
    if (parts.length === 0) setConfirmingNewFile((prev) => (prev ? false : prev));
  }, [parts.length]);

  const orderedParts = [...parts].sort((a, b) => a.order - b.order);
  const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));

  return (
    <header ref={headerRef} className="relative z-40 shrink-0 bg-white border-b border-slate-200 select-none">
      {/* Row 1: Wordmark and primary navigation */}
      <div className="h-11 sm:h-12 grid grid-cols-[1fr_auto_1fr] items-center gap-2 sm:gap-6 px-3 sm:px-6">
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            setLayersOpen(false);
            setShortcutsOpen(false);
            onChangeView('workspace');
          }}
          className="justify-self-start text-sm sm:text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0 hover:text-blue-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm"
        >
          ThermoPath
        </button>

        <nav aria-label="Primary navigation" className="flex items-center gap-4 sm:gap-7 h-full">
          {NAV_ITEMS.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={isActive ? 'page' : undefined}
                onClick={() => {
                  setSequenceOpen(false);
                  setLayersOpen(false);
                  setShortcutsOpen(false);
                  onChangeView(item.id);
                }}
                className={`relative h-full min-h-[40px] flex items-center text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${
                  isActive ? 'text-slate-900' : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                {item.label}
                {isActive && (
                  <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-blue-700" />
                )}
              </button>
            );
          })}
        </nav>

        <div aria-hidden="true" />
      </div>

      {/* Row 2: Workspace & history action bar */}
      <div className="relative border-t border-slate-200/80 bg-slate-50/90">
      <div className="flex flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible items-center gap-1 sm:gap-2 px-2 sm:px-6 py-1 sm:py-1.5 pr-6 sm:pr-6">
        {/* New file */}
        {confirmingNewFile ? (
          <div className="inline-flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                onNewFile();
                setConfirmingNewFile(false);
                setSequenceOpen(false);
                if (activeView !== 'workspace') onChangeView('workspace');
              }}
              className="inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 py-1.5 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-md transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
              title="Confirm clearing the bed and starting a new file"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              Clear bed?
            </button>
            <button
              type="button"
              onClick={() => setConfirmingNewFile(false)}
              className="min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 text-slate-600 bg-white border border-slate-300 hover:bg-slate-100 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              title="Cancel"
              aria-label="Cancel clear bed"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={parts.length === 0 || isOptimizing}
            onClick={() => setConfirmingNewFile(true)}
            title="Clear bed and start a new file"
            aria-label="New file"
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-2 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-red-50 hover:text-red-700 hover:border-red-200 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">New file</span>
          </button>
        )}

        {/* Import */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isOptimizing}
          title="Import SVG or DXF file"
          aria-label="Import SVG or DXF file"
          className="inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-2 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Upload className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden sm:inline">Import</span>
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".svg,.dxf,image/svg+xml"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              setSequenceOpen(false);
              onImportFiles(e.target.files);
              e.target.value = '';
            }
          }}
        />

        <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

        {/* Undo & Redo */}
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo || isOptimizing}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          className="inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-2 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Undo2 className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden sm:inline">Undo</span>
        </button>

        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo || isOptimizing}
          title="Redo (Ctrl+Shift+Z)"
          aria-label="Redo"
          className="inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-2 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Redo2 className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden sm:inline">Redo</span>
        </button>

        <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

        {/* Export */}
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            onQuickExport();
          }}
          disabled={parts.length === 0}
          title="Export DXF / PLT cut file"
          aria-label="Export DXF / PLT cut file"
          className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-2 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
            activeView === 'export'
              ? 'border-blue-600 bg-blue-50 text-blue-800'
              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white'
          }`}
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden sm:inline">Export</span>
        </button>

        <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

        {/* Optimize Path — pinned first on narrow phones so it stays visible without scrolling */}
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            onOptimize();
          }}
          disabled={parts.length === 0 || isOptimizing || Boolean(routeEdit)}
          title="Arrange parts and optimize cut path"
          className="order-first sm:order-none inline-flex items-center gap-1.5 min-h-[40px] sm:min-h-0 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 border border-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:border-slate-300 disabled:text-slate-600 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          <span>{isOptimizing ? 'Optimizing…' : 'Optimize'}</span>
          <span className="hidden sm:inline">{isOptimizing ? '' : 'Path'}</span>
        </button>
      </div>
      <div
        aria-hidden="true"
        className="sm:hidden pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-slate-50 to-transparent"
      />
      </div>

      {/* Row 3: CAD tool, snap & layer controls (Workspace only) */}
      {activeView === 'workspace' && (
        <div className="relative border-t border-slate-200/80 bg-white">
        <div className="flex flex-nowrap overflow-x-auto sm:flex-wrap sm:overflow-visible items-center gap-1 sm:gap-2 px-2 sm:px-6 py-1 sm:py-1.5 pr-6 sm:pr-6">
          {/* Cut Sequence */}
          <div ref={popoverRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => {
                setLayersOpen(false);
                setShortcutsOpen(false);
                setSequenceOpen((open) => !open);
              }}
              aria-expanded={sequenceOpen}
              aria-label={`Cut Sequence (${parts.length})`}
              title={`Cut Sequence (${parts.length} parts)`}
              className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                sequenceOpen
                  ? 'border-blue-600 bg-blue-50 text-blue-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <ListOrdered className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Cut Sequence</span>
              <span className="hidden sm:inline font-mono tabular-nums text-[11px] text-slate-500">
                ({parts.length})
              </span>
              <ChevronDown
                className={`hidden sm:inline w-3 h-3 text-slate-500 transition-transform ${sequenceOpen ? 'rotate-180' : ''}`}
              />
            </button>

            {sequenceOpen && (
              <div
                style={{ top: typeof window !== 'undefined' && window.innerWidth < 640 ? popoverTopPx : undefined }}
                className="fixed sm:absolute left-2 right-2 sm:left-0 sm:right-auto sm:top-full sm:mt-1.5 sm:w-[396px] max-w-[calc(100vw-1rem)] bg-white border border-slate-200 rounded-md shadow-xl z-50 flex flex-col max-h-[min(70vh,460px)]"
              >
                <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-slate-200 shrink-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-900">Cut Sequence</span>
                    <span className="font-mono text-[11px] tabular-nums text-slate-500">
                      ({parts.length})
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSequenceOpen(false)}
                    aria-label="Close parts list"
                    className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 -mr-1 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {orderedParts.length === 0 ? (
                  <p className="text-xs text-slate-500 px-3.5 py-6 text-center">
                    No contours loaded yet.
                  </p>
                ) : (
                  <ul className="overflow-y-auto cad-scroll divide-y divide-slate-200/80">
                    {orderedParts.map((part, idx) => {
                      const isSelected = part.id === selectedPartId;
                      const nextPart = orderedParts[idx + 1];
                      const routeToNext = nextPart ? part.customTravelRoutes?.[nextPart.id] : undefined;
                      const isEditingRoute =
                        routeEdit?.fromPartId === part.id && routeEdit?.toPartId === nextPart?.id;
                      const report = reportByPart.get(part.id);
                      const statusText =
                        report?.entryStatus === 'pinned_sharp'
                          ? 'Pinned'
                          : report?.entryStatus === 'pinned_smooth'
                            ? 'Pin smooth'
                            : report?.entryStatus === 'fallback_smooth'
                              ? 'Smooth'
                              : 'Sharp';
                      const statusColor =
                        report?.entryStatus === 'fallback_smooth' || report?.entryStatus === 'pinned_smooth'
                          ? 'text-amber-700'
                          : 'text-emerald-700';

                      return (
                        <li
                          key={part.id}
                          className={`flex items-center gap-1 px-2 min-h-[44px] sm:min-h-[40px] transition-colors ${
                            isSelected ? 'bg-blue-50/90' : 'hover:bg-slate-50'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              onSelectPart(part.id);
                              if (typeof window !== 'undefined' && window.innerWidth < 640) {
                                setSequenceOpen(false);
                              }
                            }}
                            aria-pressed={isSelected}
                            className="flex items-center gap-1.5 min-w-0 flex-1 py-1.5 px-1 text-left rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
                          >
                            <span className="w-5 font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
                              {idx + 1}
                            </span>
                            <span className="min-w-0 flex-1 block">
                              <span className="block text-xs text-slate-800 truncate leading-tight">
                                {part.name}
                              </span>
                              <span className="block text-[10px] text-slate-500 leading-tight tabular-nums">
                                <span className={statusColor}>{statusText}</span>
                                <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                <span className="font-mono">{part.transform.rotationDeg.toFixed(0)}°</span>
                                {part.localHoles && part.localHoles.length > 0 && (
                                  <>
                                    <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                                    <span className="text-amber-700">
                                      {part.localHoles.length} {part.localHoles.length === 1 ? 'hole' : 'holes'}
                                    </span>
                                  </>
                                )}
                              </span>
                            </span>
                          </button>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onMoveOrder(part.id, -1)}
                              disabled={idx === 0 || Boolean(routeEdit)}
                              aria-label={`Move ${part.name} earlier`}
                              title="Cut earlier"
                              className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-slate-900 disabled:text-slate-300 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onMoveOrder(part.id, 1)}
                              disabled={idx === orderedParts.length - 1 || Boolean(routeEdit)}
                              aria-label={`Move ${part.name} later`}
                              title="Cut later"
                              className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-slate-900 disabled:text-slate-300 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                            >
                              <ArrowDown className="w-3.5 h-3.5" />
                            </button>
                            {nextPart && (
                              <button
                                type="button"
                                onClick={() => {
                                  onEditTravelRoute(part.id, nextPart.id);
                                  setSequenceOpen(false);
                                }}
                                disabled={Boolean(routeEdit && !isEditingRoute)}
                                aria-label={`Edit travel route from ${part.name} to ${nextPart.name}`}
                                title={
                                  isEditingRoute
                                    ? 'Currently editing this travel route'
                                    : routeToNext?.length
                                      ? `Edit custom route to ${nextPart.name}`
                                      : `Set custom route to ${nextPart.name}`
                                }
                                className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 rounded disabled:text-slate-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                  isEditingRoute || routeToNext?.length
                                    ? 'text-orange-700 bg-orange-50'
                                    : 'text-slate-500 hover:text-slate-900'
                                }`}
                              >
                                <Route className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onToggleLock(part.id)}
                              aria-label={part.locked ? `Unlock ${part.name}` : `Lock ${part.name}`}
                              aria-pressed={part.locked}
                              title={part.locked ? 'Unlock transform' : 'Lock transform'}
                              className={`min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                                part.locked ? 'text-blue-700' : 'text-slate-500 hover:text-slate-900'
                              }`}
                            >
                              {part.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeletePart(part.id)}
                              aria-label={`Remove ${part.name}`}
                              title="Remove part"
                              className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-red-700 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>

          <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setLayersOpen(false);
              setShortcutsOpen(false);
              onChangeTool('select');
            }}
            title="Select & Move (V)"
            aria-label="Select and Move"
            aria-pressed={activeTool === 'select'}
            className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              activeTool === 'select'
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Move</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setLayersOpen(false);
              setShortcutsOpen(false);
              onChangeTool('corner');
            }}
            title="Pick Entry Corner (C)"
            aria-label="Pick Entry Corner"
            aria-pressed={activeTool === 'corner'}
            className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              activeTool === 'corner'
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Crosshair className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Pick Corner</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setLayersOpen(false);
              setShortcutsOpen(false);
              onChangeTool('route');
            }}
            title="Route Waypoints"
            aria-label="Route Waypoints"
            aria-pressed={activeTool === 'route'}
            className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              activeTool === 'route'
                ? 'border-orange-500 bg-orange-50 text-orange-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Route className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Route</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setLayersOpen(false);
              setShortcutsOpen(false);
              onChangeTool('pan');
            }}
            title="Pan Bed (H / Space)"
            aria-label="Pan Bed"
            aria-pressed={activeTool === 'pan'}
            className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              activeTool === 'pan'
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Hand className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Pan</span>
          </button>

          <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => {
              setSequenceOpen(false);
              setLayersOpen(false);
              setShortcutsOpen(false);
              onToggleSnap();
            }}
            title={`Toggle ${gridSnapMm} mm grid snap`}
            aria-label="Toggle grid snap"
            aria-pressed={snapEnabled}
            className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              snapEnabled
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <Magnet className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden sm:inline">Snap</span>
          </button>

          <div ref={layersPopoverRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => {
                setSequenceOpen(false);
                setShortcutsOpen(false);
                setLayersOpen((o) => !o);
              }}
              aria-expanded={layersOpen}
              title="Layer visibility"
              aria-label="Layer visibility"
              className={`inline-flex items-center justify-center gap-1.5 min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                layersOpen
                  ? 'border-blue-600 bg-blue-50 text-blue-800'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <Layers className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Layers</span>
              <ChevronDown
                className={`hidden sm:inline w-3 h-3 text-slate-500 transition-transform ${layersOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {layersOpen && (
              <div
                style={{ top: typeof window !== 'undefined' && window.innerWidth < 640 ? popoverTopPx : undefined }}
                className="fixed sm:absolute left-2 right-2 sm:left-0 sm:right-auto sm:top-full sm:mt-1.5 sm:w-52 py-1.5 px-2 bg-white border border-slate-200 rounded-md shadow-xl z-50"
              >
                {LAYER_ITEMS.map((item) => (
                  <label
                    key={item.key}
                    className="flex items-center gap-2 px-1.5 py-2 sm:py-1 text-xs text-slate-700 hover:bg-slate-50 rounded cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={layers[item.key]}
                      onChange={() => onToggleLayer(item.key)}
                      className="accent-blue-700 rounded"
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

          {/* Zoom controls */}
          <div
            role="group"
            aria-label="Canvas zoom controls"
            className="inline-flex items-center border border-slate-300 bg-white rounded-md overflow-hidden shrink-0 ml-auto sm:ml-0"
          >
            <button
              type="button"
              onClick={onZoomOut}
              aria-label="Zoom out"
              title="Zoom out"
              className="hidden sm:inline-flex items-center justify-center px-2 py-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="px-1.5 font-mono text-[11px] tabular-nums text-slate-700 min-w-[36px] sm:min-w-[42px] text-center select-none">
              {Math.round(zoomScale * 100)}%
            </span>
            <button
              type="button"
              onClick={onZoomIn}
              aria-label="Zoom in"
              title="Zoom in"
              className="hidden sm:inline-flex items-center justify-center px-2 py-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onFitBed}
              aria-label="Fit bed to viewport"
              title="Fit bed (F)"
              className="inline-flex items-center justify-center min-h-[40px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-1.5 sm:px-2 py-1.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 border-l border-slate-200 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Keyboard shortcuts helper (desktop) */}
          <div ref={shortcutsPopoverRef} className="relative hidden md:block ml-auto shrink-0">
            <button
              type="button"
              onClick={() => {
                setSequenceOpen(false);
                setLayersOpen(false);
                setShortcutsOpen((o) => !o);
              }}
              aria-expanded={shortcutsOpen}
              aria-label="Keyboard shortcuts"
              title="Keyboard shortcuts"
              className={`inline-flex items-center justify-center p-1.5 text-xs font-medium border rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                shortcutsOpen
                  ? 'border-blue-600 bg-blue-50 text-blue-800'
                  : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <HelpCircle className="w-3.5 h-3.5" />
            </button>
            {shortcutsOpen && (
              <div className="absolute right-0 top-full mt-1.5 w-64 p-3 bg-white border border-slate-200 rounded-md shadow-xl z-50">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-slate-900">Keyboard shortcuts</span>
                  <button
                    type="button"
                    onClick={() => setShortcutsOpen(false)}
                    aria-label="Close shortcuts"
                    className="p-0.5 text-slate-500 hover:text-slate-900 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <dl className="space-y-1.5 text-[11px]">
                  {SHORTCUTS.map((s) => (
                    <div key={s.keys} className="flex items-center justify-between gap-2">
                      <dt className="text-slate-600">{s.desc}</dt>
                      <dd className="font-mono text-[10px] px-1.5 py-0.5 bg-slate-100 border border-slate-200 rounded text-slate-700 whitespace-nowrap">
                        {s.keys}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        </div>
        <div
          aria-hidden="true"
          className="sm:hidden pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l from-white to-transparent"
        />
        </div>
      )}
    </header>
  );
}
