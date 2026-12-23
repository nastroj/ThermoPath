import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Download,
  FilePlus2,
  ListOrdered,
  Lock,
  Redo2,
  Route,
  Sparkles,
  Trash2,
  Undo2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import type {
  AppView,
  ComputedToolpath,
  CustomTravelRouteEdit,
  PartContour,
} from '../types/cad';

interface TopBarProps {
  activeView: AppView;
  onChangeView: (view: AppView) => void;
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

export function TopBar({
  activeView,
  onChangeView,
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
  const [confirmingNewFile, setConfirmingNewFile] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!sequenceOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setSequenceOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSequenceOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sequenceOpen]);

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
    <header className="relative z-40 shrink-0 bg-white border-b border-slate-200 select-none">
      {/* Row 1: Wordmark and primary navigation */}
      <div className="h-11 sm:h-12 flex items-center justify-between gap-3 sm:gap-6 px-3 sm:px-6">
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            onChangeView('workspace');
          }}
          className="text-sm sm:text-base font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0 hover:text-blue-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm"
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
                onClick={() => {
                  setSequenceOpen(false);
                  onChangeView(item.id);
                }}
                className={`relative h-full flex items-center text-xs sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:text-blue-700 ${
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

        <div className="hidden sm:block w-24 shrink-0" aria-hidden="true" />
      </div>

      {/* Row 2: Workspace & history action bar */}
      <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 px-3 sm:px-6 py-1.5 bg-slate-50/90 border-t border-slate-200/80">
        {/* New file */}
        {confirmingNewFile ? (
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                onNewFile();
                setConfirmingNewFile(false);
                setSequenceOpen(false);
                if (activeView !== 'workspace') onChangeView('workspace');
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-red-700 hover:bg-red-800 rounded-md transition-colors whitespace-nowrap"
              title="Confirm clearing the bed and starting a new file"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              Clear bed?
            </button>
            <button
              type="button"
              onClick={() => setConfirmingNewFile(false)}
              className="p-1.5 text-slate-600 bg-white border border-slate-300 hover:bg-slate-100 rounded-md transition-colors"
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
            className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-red-50 hover:text-red-700 hover:border-red-200 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <FilePlus2 className="w-3.5 h-3.5" />
            <span>New file</span>
          </button>
        )}

        {/* Import */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isOptimizing}
          title="Import SVG or DXF file"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Upload className="w-3.5 h-3.5" />
          <span>Import</span>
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

        {/* Optimize Path */}
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            onOptimize();
          }}
          disabled={parts.length === 0 || isOptimizing || Boolean(routeEdit)}
          title="Arrange parts and optimize cut path"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 border border-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:border-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{isOptimizing ? 'Optimizing…' : 'Optimize Path'}</span>
        </button>

        {/* Export */}
        <button
          type="button"
          onClick={() => {
            setSequenceOpen(false);
            onQuickExport();
          }}
          disabled={parts.length === 0}
          title="Export DXF / PLT cut file"
          className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
            activeView === 'export'
              ? 'border-blue-600 bg-blue-50 text-blue-800'
              : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white'
          }`}
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export</span>
        </button>

        <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

        {/* Cut Sequence */}
        <div ref={popoverRef} className="relative">
          <button
            type="button"
            onClick={() => setSequenceOpen((open) => !open)}
            aria-expanded={sequenceOpen}
            aria-label={`Cut Sequence (${parts.length})`}
            title="Cut Sequence (List of parts)"
            className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
              sequenceOpen
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 hover:text-slate-900'
            }`}
          >
            <ListOrdered className="w-3.5 h-3.5" />
            <span>Cut Sequence</span>
            <span className="font-mono tabular-nums text-[11px] text-slate-500">
              ({parts.length})
            </span>
            <ChevronDown
              className={`w-3 h-3 text-slate-400 transition-transform ${sequenceOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {sequenceOpen && (
            <div className="fixed sm:absolute left-2 right-2 sm:left-0 sm:right-auto top-[5.75rem] sm:top-full sm:mt-1.5 sm:w-[372px] max-w-[calc(100vw-1rem)] bg-white border border-slate-200 rounded-md shadow-xl z-50 flex flex-col max-h-[min(70vh,460px)]">
              <div className="flex items-center justify-between px-3.5 py-2.5 border-b border-slate-200 shrink-0">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-slate-900">Cut Sequence</span>
                  <span className="font-mono text-[11px] tabular-nums text-slate-400">
                    ({parts.length})
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setSequenceOpen(false)}
                  aria-label="Close parts list"
                  className="p-1 -mr-1 text-slate-400 hover:text-slate-800 rounded"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              {orderedParts.length === 0 ? (
                <p className="text-xs text-slate-400 px-3.5 py-6 text-center">
                  No contours loaded yet.
                </p>
              ) : (
                <div className="overflow-y-auto cad-scroll divide-y divide-slate-200/80">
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
                      <div
                        key={part.id}
                        onClick={() => {
                          onSelectPart(part.id);
                          if (activeView !== 'workspace') {
                            onChangeView('workspace');
                            setSequenceOpen(false);
                          }
                        }}
                        className={`flex items-center gap-1.5 px-3 h-10 cursor-pointer transition-colors ${
                          isSelected ? 'bg-blue-50/90' : 'hover:bg-slate-50'
                        }`}
                      >
                        <span className="w-5 font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                          {idx + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs text-slate-800 truncate leading-tight">
                            {part.name}
                          </div>
                          <div className="text-[10px] text-slate-500 leading-tight tabular-nums">
                            <span className={statusColor}>{statusText}</span>
                            <span className="mx-1 text-slate-300">·</span>
                            <span className="font-mono">{part.transform.rotationDeg.toFixed(0)}°</span>
                            {part.localHoles && part.localHoles.length > 0 && (
                              <>
                                <span className="mx-1 text-slate-300">·</span>
                                <span className="text-amber-700">
                                  {part.localHoles.length} {part.localHoles.length === 1 ? 'hole' : 'holes'}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            onClick={() => onMoveOrder(part.id, -1)}
                            disabled={idx === 0 || Boolean(routeEdit)}
                            title="Cut earlier"
                            className="p-1 text-slate-400 hover:text-slate-900 disabled:text-slate-200 rounded"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onMoveOrder(part.id, 1)}
                            disabled={idx === orderedParts.length - 1 || Boolean(routeEdit)}
                            title="Cut later"
                            className="p-1 text-slate-400 hover:text-slate-900 disabled:text-slate-200 rounded"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          {nextPart && (
                            <button
                              type="button"
                              onClick={() => {
                                onEditTravelRoute(part.id, nextPart.id);
                                if (activeView !== 'workspace') onChangeView('workspace');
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
                              className={`p-1 rounded disabled:text-slate-200 ${
                                isEditingRoute || routeToNext?.length
                                  ? 'text-orange-700 bg-orange-50'
                                  : 'text-slate-400 hover:text-slate-900'
                              }`}
                            >
                              <Route className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onToggleLock(part.id)}
                            title={part.locked ? 'Unlock transform' : 'Lock transform'}
                            className={`p-1 rounded ${
                              part.locked ? 'text-blue-700' : 'text-slate-400 hover:text-slate-900'
                            }`}
                          >
                            {part.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeletePart(part.id)}
                            title="Remove part"
                            className="p-1 text-slate-400 hover:text-red-700 rounded"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <span className="hidden sm:block h-5 w-px bg-slate-200 mx-0.5 shrink-0" aria-hidden="true" />

        {/* Undo & Redo */}
        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo || isOptimizing}
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Undo2 className="w-3.5 h-3.5" />
          <span>Undo</span>
        </button>

        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo || isOptimizing}
          title="Redo (Ctrl+Shift+Z)"
          aria-label="Redo"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 hover:text-slate-900 disabled:text-slate-400 disabled:border-slate-200 disabled:hover:bg-white rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
        >
          <Redo2 className="w-3.5 h-3.5" />
          <span>Redo</span>
        </button>
      </div>
    </header>
  );
}
