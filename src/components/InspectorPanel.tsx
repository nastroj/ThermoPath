import { useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Copy,
  FlipHorizontal2,
  FlipVertical2,
  Lock,
  Redo2,
  RotateCcw,
  RotateCw,
  Trash2,
  Undo2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import type {
  ComputedToolpath,
  ImportUnit,
  MachineSettings,
  OptimizationSummary,
  PartContour,
  RotationMode,
  ValidationResult,
} from '../types/cad';
import {
  getBoundingBox,
  getCandidateCorners,
  getWorldPoints,
  normalizeAngleDeg,
} from '../core/geometry';

interface InspectorPanelProps {
  parts: PartContour[];
  selectedPartId: string | null;
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  validation: ValidationResult;
  lastSummary: OptimizationSummary | null;
  importUnit: ImportUnit;
  importStatus: { kind: 'ok' | 'error'; message: string } | null;
  canUndo: boolean;
  canRedo: boolean;
  isOptimizing?: boolean;
  onChangeImportUnit: (unit: ImportUnit) => void;
  onImportFiles: (files: FileList | File[]) => void;
  onClearAll: () => void;
  onUpdateSettings: (patch: Partial<MachineSettings>) => void;
  onOptimize: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelectPart: (partId: string) => void;
  onMoveOrder: (partId: string, dir: -1 | 1) => void;
  onToggleLock: (partId: string) => void;
  onDuplicatePart: (partId: string) => void;
  onDeletePart: (partId: string) => void;
  onUpdatePartTransform: (partId: string, patch: Partial<PartContour['transform']>, recordHistory?: boolean) => void;
  onResetPartTransform: (partId: string) => void;
  onClearPin: (partId: string) => void;
  onSetPinnedCorner: (partId: string, cornerIndex: number | null) => void;
  onClose?: () => void;
}

export function InspectorPanel({
  parts,
  selectedPartId,
  settings,
  toolpath,
  validation,
  lastSummary,
  importUnit,
  importStatus,
  canUndo,
  canRedo,
  isOptimizing = false,
  onChangeImportUnit,
  onImportFiles,
  onClearAll,
  onUpdateSettings,
  onOptimize,
  onUndo,
  onRedo,
  onSelectPart,
  onMoveOrder,
  onToggleLock,
  onDuplicatePart,
  onDeletePart,
  onUpdatePartTransform,
  onResetPartTransform,
  onClearPin,
  onSetPinnedCorner,
  onClose,
}: InspectorPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);

  const orderedParts = [...parts].sort((a, b) => a.order - b.order);
  const selectedPart = parts.find((p) => p.id === selectedPartId) ?? null;
  const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onImportFiles(e.dataTransfer.files);
    }
  };

  const bridgeDeltaPct =
    lastSummary && lastSummary.beforeBridgeMm > 0.5
      ? ((lastSummary.afterBridgeMm - lastSummary.beforeBridgeMm) / lastSummary.beforeBridgeMm) * 100
      : null;

  return (
    <aside className="fixed inset-y-0 right-0 z-40 w-[min(92vw,340px)] shadow-xl lg:static lg:z-auto lg:w-[340px] lg:shadow-none shrink-0 bg-slate-50 border-l border-slate-200 flex flex-col min-h-0 overflow-y-auto cad-scroll">
      {/* Drawer header for mobile and quick hide on desktop */}
      {onClose && (
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-200 bg-white lg:hidden shrink-0">
          <span className="text-xs font-semibold text-slate-900">Inspector</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector"
            className="p-1.5 -mr-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
      {/* 1. File Import */}
      <section className="p-4 border-b border-slate-200">
        <div className="flex items-center justify-between mb-2.5">
          <h2 className="text-xs font-semibold text-slate-900">Import Geometry</h2>
          <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <span>Units</span>
            <select
              value={importUnit}
              onChange={(e) => onChangeImportUnit(e.target.value as ImportUnit)}
              className="px-1.5 py-0.5 text-[11px] font-mono bg-white border border-slate-200 rounded text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-600"
            >
              <option value="auto">Auto</option>
              <option value="mm">mm</option>
              <option value="cm">cm</option>
              <option value="in">in</option>
              <option value="px96">px</option>
            </select>
          </label>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
          }}
          className={`flex items-center justify-center gap-2.5 px-3 py-3 border border-dashed rounded-md text-xs transition-colors ${
            dragActive
              ? 'border-blue-600 bg-blue-50 text-blue-800'
              : 'border-slate-300 bg-white text-slate-600 hover:border-slate-400 hover:text-slate-900'
          }`}
        >
          <Upload className="w-4 h-4 shrink-0 text-slate-500" />
          <span className="truncate">Drop SVG or DXF file, or browse</span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".svg,.dxf,image/svg+xml"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                onImportFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
        </div>

        {importStatus && (
          <p
            className={`mt-2 text-[11px] flex items-start gap-1.5 leading-snug ${
              importStatus.kind === 'error' ? 'text-red-700' : 'text-emerald-700'
            }`}
          >
            {importStatus.kind === 'error' ? (
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            )}
            <span>{importStatus.message}</span>
          </p>
        )}
      </section>

      {/* 2. Optimization & ThermoCut Settings */}
      <section className="p-4 border-b border-slate-200 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-900">Toolpath Optimizer</h2>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onUndo}
              disabled={!canUndo}
              title="Undo"
              aria-label="Undo"
              className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 disabled:text-slate-300 rounded"
            >
              <Undo2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onRedo}
              disabled={!canRedo}
              title="Redo"
              aria-label="Redo"
              className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 disabled:text-slate-300 rounded"
            >
              <Redo2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Bed dimensions */}
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Bed X (mm)</span>
              <input
                type="number"
                min={100}
                max={5000}
                value={settings.bedWidth}
                onChange={(e) => onUpdateSettings({ bedWidth: Math.max(100, Number(e.target.value) || 1150) })}
                className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Bed Y (mm)</span>
              <input
                type="number"
                min={100}
                max={3000}
                value={settings.bedHeight}
                onChange={(e) => onUpdateSettings({ bedHeight: Math.max(100, Number(e.target.value) || 550) })}
                className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
          </div>
          <div className="flex items-center gap-2 text-[10px] text-slate-500">
            <span>Sheet:</span>
            <button
              type="button"
              onClick={() => onUpdateSettings({ bedWidth: 1150, bedHeight: 550 })}
              className={`font-mono transition-colors ${
                settings.bedWidth === 1150 && settings.bedHeight === 550
                  ? 'text-blue-700 font-medium'
                  : 'hover:text-slate-900'
              }`}
            >
              1150×550 usable
            </button>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => onUpdateSettings({ bedWidth: 1250, bedHeight: 600 })}
              className={`font-mono transition-colors ${
                settings.bedWidth === 1250 && settings.bedHeight === 600
                  ? 'text-blue-700 font-medium'
                  : 'hover:text-slate-900'
              }`}
            >
              1250×600 full
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label className="block">
            <span className="text-[11px] text-slate-500 block mb-1">Clearance (mm)</span>
            <input
              type="number"
              min={0}
              max={150}
              value={settings.clearanceMm}
              onChange={(e) => onUpdateSettings({ clearanceMm: Math.max(0, Number(e.target.value) || 0) })}
              className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
            />
          </label>
          <label className="block">
            <span className="text-[11px] text-slate-500 block mb-1">Feed (mm/s)</span>
            <input
              type="number"
              min={1}
              max={120}
              value={settings.feedRateMmPerSec}
              onChange={(e) => onUpdateSettings({ feedRateMmPerSec: Math.max(1, Number(e.target.value) || 12) })}
              className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
            />
          </label>
        </div>

        {/* Min sharp corner turning angle */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <span className="text-[11px] text-slate-500">Min corner angle</span>
            <span className="text-[11px] font-mono tabular-nums text-slate-700">
              {settings.minCornerAngleDeg}°
            </span>
          </div>
          <input
            type="range"
            min={10}
            max={90}
            step={1}
            value={settings.minCornerAngleDeg}
            onChange={(e) => onUpdateSettings({ minCornerAngleDeg: Number(e.target.value) })}
            className="w-full accent-blue-700 h-1.5"
          />
        </div>

        {/* Cut priority switch (quality vs shortest path) */}
        <div className="space-y-1.5">
          <span className="text-[11px] text-slate-500 block">Cut priority</span>
          <div className="grid grid-cols-2 gap-0.5 p-0.5 bg-slate-200/75 rounded-md">
            <button
              type="button"
              onClick={() => onUpdateSettings({ cutStrategy: 'single_corner' })}
              className={`py-1.5 px-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                settings.cutStrategy === 'single_corner'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Part quality
            </button>
            <button
              type="button"
              onClick={() => onUpdateSettings({ cutStrategy: 'split_pass' })}
              className={`py-1.5 px-2 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                settings.cutStrategy === 'split_pass'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Shortest path
            </button>
          </div>
          <p className="text-[10px] text-slate-500 leading-snug">
            {settings.cutStrategy === 'single_corner'
              ? 'Cuts each part completely in one pass for cleanest edges.'
              : 'Splits each part: outer side going out, left side returning home.'}
          </p>
        </div>

        {/* Rotation mode */}
        <label className="block">
          <span className="text-[11px] text-slate-500 block mb-1">Part rotation</span>
          <select
            value={settings.rotationMode}
            onChange={(e) => onUpdateSettings({ rotationMode: e.target.value as RotationMode })}
            className="w-full px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-600"
          >
            <option value="free">Free 360°</option>
            <option value="step15">15° steps</option>
            <option value="step90">90° only</option>
            <option value="locked">Keep angle</option>
          </select>
        </label>

        {/* Allow mirroring during optimization */}
        <div className="pt-0.5">
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.allowMirroring}
              onChange={(e) => onUpdateSettings({ allowMirroring: e.target.checked })}
              className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
            />
            Allow part mirroring
          </label>
          <p className="text-[10px] text-slate-500 leading-snug mt-0.5 pl-5">
            For flat parts you can flip over. Keep off for letters or one-sided faces.
          </p>
        </div>

        <div className="flex items-center justify-between text-[11px] text-slate-500 pt-0.5">
          <span>Wire start point</span>
          <span className="font-mono text-slate-700">Bottom-left (0, 0)</span>
        </div>

        <div className="flex flex-col gap-1.5 pt-0.5">
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.returnToStart}
              onChange={(e) => onUpdateSettings({ returnToStart: e.target.checked })}
              className="accent-blue-700"
            />
            <span>Return wire to bottom-left start</span>
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={settings.respectPinnedCorners}
              onChange={(e) => onUpdateSettings({ respectPinnedCorners: e.target.checked })}
              className="accent-blue-700"
            />
            <span>Keep manually pinned corners</span>
          </label>
        </div>

        {/* Optimize button */}
        <button
          type="button"
          onClick={onOptimize}
          disabled={parts.length === 0 || isOptimizing}
          className="w-full py-2.5 px-4 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1"
        >
          {isOptimizing ? 'Optimizing…' : 'Optimize Path'}
        </button>

        {/* Optimization result summary (clean text, no pills) */}
        {lastSummary && (
          <div className="text-[11px] text-slate-600 leading-relaxed pt-0.5 tabular-nums">
            <span className="text-slate-900 font-medium">Bridge travel:</span>{' '}
            <span className="font-mono">{lastSummary.beforeBridgeMm.toFixed(0)}</span>
            {' → '}
            <span className="font-mono text-slate-900 font-medium">{lastSummary.afterBridgeMm.toFixed(0)} mm</span>
            {bridgeDeltaPct !== null && (
              <span className={bridgeDeltaPct <= 0 ? 'text-emerald-700 ml-1' : 'text-amber-700 ml-1'}>
                ({bridgeDeltaPct > 0 ? '+' : ''}{bridgeDeltaPct.toFixed(0)}%)
              </span>
            )}
            <span className="text-slate-300 mx-1.5">·</span>
            <span className="font-mono">
              {lastSummary.afterSharpCount}/{lastSummary.totalParts}
            </span>{' '}
            sharp
            {lastSummary.beforeCrossings !== lastSummary.afterCrossings && (
              <>
                <span className="text-slate-300 mx-1.5">·</span>
                <span>
                  Crossings {lastSummary.beforeCrossings} → {lastSummary.afterCrossings}
                </span>
              </>
            )}
          </div>
        )}

        {/* Styrodur zero-crossing routing note & leftover reusable rectangle */}
        {parts.length > 0 && (() => {
          const allBb = getBoundingBox(parts.flatMap((p) => getWorldPoints(p)));
          const stripW = Math.min(settings.bedWidth, Math.ceil(allBb.maxX + Math.max(4, settings.clearanceMm)));
          const remW = Math.max(0, settings.bedWidth - stripW);
          const remPct = (remW / Math.max(1, settings.bedWidth)) * 100;
          return (
            <div className="text-[11px] text-slate-600 tabular-nums space-y-0.5">
              <div>
                Used strip:{' '}
                <span className="font-mono font-medium text-slate-900">
                  {stripW} × {Math.ceil(allBb.maxY)} mm
                </span>
              </div>
              {remW > 0 && (
                <div>
                  Remnant:{' '}
                  <span className="font-mono font-medium text-emerald-700">
                    {remW} × {settings.bedHeight} mm
                  </span>
                  <span className="text-slate-400 ml-1">({remPct.toFixed(0)}% free)</span>
                </div>
              )}
            </div>
          );
        })()}
        {parts.length > 0 && validation.bridgeCrossings.length === 0 && (
          <p className="text-[11px] flex items-center gap-1.5 text-emerald-700 leading-snug">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>
              {toolpath.detourCount > 0
                ? `Zero crossings · ${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'} around Styrodur`
                : 'Zero crossings · straight corner-to-corner path'}
            </span>
          </p>
        )}

        {/* Live validation warnings */}
        {parts.length > 0 && !validation.isValid && (
          <div className="text-[11px] text-red-700 space-y-0.5 pt-1">
            {validation.outOfBoundsPartIds.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.outOfBoundsPartIds.length} part(s) outside bed bounds
              </p>
            )}
            {validation.overlappingPairs.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.overlappingPairs.length} overlapping or too-close pair(s)
              </p>
            )}
            {validation.bridgeCrossings.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.bridgeCrossings.length} bridge(s) cross another part
              </p>
            )}
          </div>
        )}
      </section>

      {/* 3. Parts & Sequence List */}
      <section className="p-4 border-b border-slate-200">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-xs font-semibold text-slate-900">
            Cut Sequence <span className="text-slate-400 font-normal font-mono">({parts.length})</span>
          </h2>
          {parts.length > 0 && (
            <button
              type="button"
              onClick={onClearAll}
              className="text-[11px] text-slate-500 hover:text-red-700 transition-colors"
            >
              Clear all
            </button>
          )}
        </div>

        {orderedParts.length === 0 ? (
          <p className="text-xs text-slate-400 py-2">No contours loaded yet.</p>
        ) : (
          <div className="divide-y divide-slate-200/80 border-t border-b border-slate-200/80">
            {orderedParts.map((part, idx) => {
              const isSelected = part.id === selectedPartId;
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
                  onClick={() => onSelectPart(part.id)}
                  className={`flex items-center gap-1.5 px-2 h-9 cursor-pointer transition-colors ${
                    isSelected ? 'bg-blue-50/90' : 'hover:bg-slate-100/80'
                  }`}
                >
                  <span className="w-4 font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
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
                      disabled={idx === 0}
                      title="Cut earlier"
                      className="p-1 text-slate-400 hover:text-slate-900 disabled:text-slate-200 rounded"
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onMoveOrder(part.id, 1)}
                      disabled={idx === orderedParts.length - 1}
                      title="Cut later"
                      className="p-1 text-slate-400 hover:text-slate-900 disabled:text-slate-200 rounded"
                    >
                      <ArrowDown className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onToggleLock(part.id)}
                      title={part.locked ? 'Unlock transform' : 'Lock transform'}
                      className={`p-1 rounded ${
                        part.locked ? 'text-blue-700' : 'text-slate-400 hover:text-slate-900'
                      }`}
                    >
                      {part.locked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeletePart(part.id)}
                      title="Remove part"
                      className="p-1 text-slate-400 hover:text-red-700 rounded"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Contextual Selected Part Inspector */}
      {selectedPart && (
        <section className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-slate-900 truncate">{selectedPart.name}</h2>
            <button
              type="button"
              onClick={() => onResetPartTransform(selectedPart.id)}
              className="text-[11px] text-slate-500 hover:text-slate-900 whitespace-nowrap shrink-0"
            >
              Reset
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">X (mm)</span>
              <input
                type="number"
                value={Number(selectedPart.transform.x.toFixed(1))}
                onChange={(e) =>
                  onUpdatePartTransform(selectedPart.id, { x: Number(e.target.value) || 0 }, true)
                }
                className="w-full px-1.5 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Y (mm)</span>
              <input
                type="number"
                value={Number(selectedPart.transform.y.toFixed(1))}
                onChange={(e) =>
                  onUpdatePartTransform(selectedPart.id, { y: Number(e.target.value) || 0 }, true)
                }
                className="w-full px-1.5 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Angle (°)</span>
              <input
                type="number"
                value={Number(selectedPart.transform.rotationDeg.toFixed(1))}
                onChange={(e) =>
                  onUpdatePartTransform(
                    selectedPart.id,
                    { rotationDeg: normalizeAngleDeg(Number(e.target.value) || 0) },
                    true,
                  )
                }
                className="w-full px-1.5 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() =>
                onUpdatePartTransform(
                  selectedPart.id,
                  { rotationDeg: normalizeAngleDeg(selectedPart.transform.rotationDeg + 90) },
                  true,
                )
              }
              title="Rotate 90° CCW"
              className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 text-[11px] bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
            >
              <RotateCcw className="w-3 h-3" />
              90°
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePartTransform(
                  selectedPart.id,
                  { rotationDeg: normalizeAngleDeg(selectedPart.transform.rotationDeg - 90) },
                  true,
                )
              }
              title="Rotate 90° CW"
              className="flex-1 inline-flex items-center justify-center gap-1 py-1.5 text-[11px] bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
            >
              <RotateCw className="w-3 h-3" />
              90°
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePartTransform(selectedPart.id, { flipX: !selectedPart.transform.flipX }, true)
              }
              title="Flip horizontal"
              className={`p-1.5 bg-white border rounded ${
                selectedPart.transform.flipX
                  ? 'border-blue-600 text-blue-700 bg-blue-50'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              <FlipHorizontal2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdatePartTransform(selectedPart.id, { flipY: !selectedPart.transform.flipY }, true)
              }
              title="Flip vertical"
              className={`p-1.5 bg-white border rounded ${
                selectedPart.transform.flipY
                  ? 'border-blue-600 text-blue-700 bg-blue-50'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              <FlipVertical2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onDuplicatePart(selectedPart.id)}
              title="Duplicate part"
              className="p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Entry corner selector */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <span className="text-[11px] text-slate-500">Entry corner</span>
              {selectedPart.pinnedEntryCornerIndex !== null && (
                <button
                  type="button"
                  onClick={() => onClearPin(selectedPart.id)}
                  className="text-[11px] text-blue-700 hover:underline"
                >
                  Auto pick
                </button>
              )}
            </div>
            <select
              value={selectedPart.pinnedEntryCornerIndex === null ? 'auto' : String(selectedPart.pinnedEntryCornerIndex)}
              onChange={(e) =>
                onSetPinnedCorner(
                  selectedPart.id,
                  e.target.value === 'auto' ? null : Number(e.target.value),
                )
              }
              className="w-full px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
            >
              <option value="auto">Automatic best sharp corner</option>
              {getCandidateCorners(selectedPart).map((c) => (
                <option key={c.index} value={String(c.index)}>
                  Vertex #{c.index} · {c.isSharp ? `${c.turnAngleDeg.toFixed(0)}° sharp` : 'smooth'}
                </option>
              ))}
            </select>
          </div>
        </section>
      )}
    </aside>
  );
}
