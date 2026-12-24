import { ProjectAndPresets } from './ProjectAndPresets';
import { QuantityControl } from './QuantityControl';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  FlipHorizontal2,
  FlipVertical2,
  RotateCcw,
  RotateCw,
  Upload,
  X,
} from 'lucide-react';
import {
  DEFAULT_FEED_RATE_CM_PER_MIN,
  MAX_FEED_RATE_CM_PER_MIN,
  MIN_FEED_RATE_CM_PER_MIN,
  type ComputedToolpath,
  type CornerLoopMode,
  type ImportUnit,
  type MachineSettings,
  type OptimizationSummary,
  type PartContour,
  type RotationMode,
  type StartEdge,
  type ValidationResult,
} from '../types/cad';
import {
  getBoundingBox,
  getCandidateCorners,
  getPartCenterOfGravity,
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
  isOptimizing?: boolean;
  onChangeImportUnit: (unit: ImportUnit) => void;
  onImportFiles: (files: FileList | File[]) => void;
  onUpdateSettings: (patch: Partial<MachineSettings>) => void;
  onUpdatePartTransform: (partId: string, patch: Partial<PartContour['transform']>, recordHistory?: boolean) => void;
  onResizePart: (partId: string, width: number, height: number) => void;
  onResizeImportGroup: (importGroupId: string, width: number, height: number) => void;
  onResetPartTransform: (partId: string) => void;
  onDuplicatePart: (partId: string, count?: number) => void;
  onClearPin: (partId: string) => void;
  onSetPinnedCorner: (partId: string, cornerIndex: number | null) => void;
  onSetPinnedExitCorner: (partId: string, cornerIndex: number | null) => void;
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
  isOptimizing = false,
  onChangeImportUnit,
  onImportFiles,
  onUpdateSettings,
  onUpdatePartTransform,
  onResizePart,
  onResizeImportGroup,
  onResetPartTransform,
  onDuplicatePart,
  onClearPin,
  onSetPinnedCorner,
  onSetPinnedExitCorner,
  onClose,
}: InspectorPanelProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [targetWidth, setTargetWidth] = useState('');
  const [targetHeight, setTargetHeight] = useState('');
  const [keepPartAspectRatio, setKeepPartAspectRatio] = useState(true);
  const [resizeGroupId, setResizeGroupId] = useState('');
  const [groupTargetWidth, setGroupTargetWidth] = useState('');
  const [groupTargetHeight, setGroupTargetHeight] = useState('');
  const [keepGroupAspectRatio, setKeepGroupAspectRatio] = useState(true);
  const [feedCmMinInput, setFeedCmMinInput] = useState(() =>
    String(Math.round(settings.feedRateMmPerSec * 6 * 10) / 10),
  );
  const [isMobileDrawer, setIsMobileDrawer] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => setIsMobileDrawer(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (!isMobileDrawer || !onClose) return;
    closeBtnRef.current?.focus();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMobileDrawer, onClose]);

  useEffect(() => {
    const formatted = String(Math.round(settings.feedRateMmPerSec * 6 * 10) / 10);
    setFeedCmMinInput((prev) => {
      const prevNum = Number(prev);
      if (prev !== '' && Number.isFinite(prevNum) && Math.abs(prevNum - settings.feedRateMmPerSec * 6) < 0.05) {
        return prev;
      }
      return formatted;
    });
  }, [settings.feedRateMmPerSec]);

  const selectedPart = parts.find((p) => p.id === selectedPartId) ?? null;
  const selectedPartSize = selectedPart ? getBoundingBox(selectedPart.localPoints) : null;
  const importedGroups = useMemo(() => {
    const groups = new Map<string, { id: string; name: string; parts: PartContour[] }>();
    for (const part of parts) {
      if (!part.importGroupId || !part.importFileName) continue;
      const group = groups.get(part.importGroupId);
      if (group) group.parts.push(part);
      else groups.set(part.importGroupId, { id: part.importGroupId, name: part.importFileName, parts: [part] });
    }
    return Array.from(groups.values()).map((group) => ({
      ...group,
      bounds: getBoundingBox(group.parts.flatMap((part) => getWorldPoints(part))),
    }));
  }, [parts]);
  const importGroupKey = importedGroups.map((group) => group.id).join('\0');
  const selectedImportGroup = importedGroups.find((group) => group.id === resizeGroupId) ?? null;
  const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));
  const selectedPartReport = selectedPart ? reportByPart.get(selectedPart.id) ?? null : null;
  const selectedPartCoG = selectedPart
    ? selectedPartReport?.centerOfGravity ?? getPartCenterOfGravity(selectedPart)
    : null;

  useEffect(() => {
    if (!selectedPartSize) return;
    const w = selectedPartSize.width.toFixed(2);
    const h = selectedPartSize.height.toFixed(2);
    setTargetWidth((prev) => (prev === w ? prev : w));
    setTargetHeight((prev) => (prev === h ? prev : h));
  }, [selectedPart?.id, selectedPartSize?.width, selectedPartSize?.height]);

  useEffect(() => {
    if (selectedPart?.importGroupId && importedGroups.some((group) => group.id === selectedPart.importGroupId)) {
      setResizeGroupId(selectedPart.importGroupId);
    } else {
      setResizeGroupId((prev) => (importedGroups.some((group) => group.id === prev) ? prev : importedGroups[0]?.id ?? ''));
    }
  }, [selectedPart?.importGroupId, importGroupKey]);

  useEffect(() => {
    if (!selectedImportGroup) return;
    const gw = selectedImportGroup.bounds.width.toFixed(2);
    const gh = selectedImportGroup.bounds.height.toFixed(2);
    setGroupTargetWidth((prev) => (prev === gw ? prev : gw));
    setGroupTargetHeight((prev) => (prev === gh ? prev : gh));
  }, [
    selectedImportGroup?.id,
    selectedImportGroup?.bounds.width,
    selectedImportGroup?.bounds.height,
  ]);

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
  const parsedTargetWidth = Number(targetWidth);
  const parsedTargetHeight = Number(targetHeight);
  const canResizePart =
    Number.isFinite(parsedTargetWidth) &&
    parsedTargetWidth > 0 &&
    parsedTargetWidth <= settings.bedWidth &&
    Number.isFinite(parsedTargetHeight) &&
    parsedTargetHeight > 0 &&
    parsedTargetHeight <= settings.bedHeight;
  const parsedGroupTargetWidth = Number(groupTargetWidth);
  const parsedGroupTargetHeight = Number(groupTargetHeight);
  const canResizeImportGroup =
    Number.isFinite(parsedGroupTargetWidth) &&
    parsedGroupTargetWidth > 0 &&
    parsedGroupTargetWidth <= settings.bedWidth &&
    Number.isFinite(parsedGroupTargetHeight) &&
    parsedGroupTargetHeight > 0 &&
    parsedGroupTargetHeight <= settings.bedHeight;

  return (
    <aside
      role={isMobileDrawer ? 'dialog' : undefined}
      aria-modal={isMobileDrawer ? true : undefined}
      aria-label="Inspector and settings"
      className="fixed inset-x-0 bottom-0 z-40 max-h-[78vh] rounded-t-2xl border-t border-slate-200 shadow-2xl pb-[env(safe-area-inset-bottom)] lg:static lg:inset-auto lg:z-auto lg:max-h-none lg:w-[340px] xl:w-[380px] 2xl:w-[400px] lg:rounded-none lg:border-t-0 lg:border-l lg:shadow-none lg:pb-0 shrink-0 bg-slate-50 flex flex-col min-h-0 overflow-y-auto cad-scroll"
    >
      {/* Sticky bottom-sheet handle & close bar on mobile/tablet (< lg) */}
      {onClose && (
        <div className="sticky top-0 z-10 flex flex-col border-b border-slate-200 bg-white rounded-t-2xl lg:hidden shrink-0">
          <div className="w-10 h-1 bg-slate-300 rounded-full mx-auto mt-2 mb-0.5" aria-hidden="true" />
          <div className="flex items-center justify-between px-4 py-2">
            <span className="text-xs font-semibold text-slate-900 truncate">
              {selectedPart ? selectedPart.name : 'Inspector & Settings'}
            </span>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close inspector"
              className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center -mr-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      {/* File dropzone & import units */}
      <section className="p-4 border-b border-slate-200 bg-white space-y-2.5">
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

        <div
          role="button"
          tabIndex={0}
          onClick={() => !isOptimizing && fileInputRef.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !isOptimizing) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          className={`flex items-center justify-center gap-2 px-3 py-2.5 border border-dashed rounded-md text-[11px] cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
            dragActive
              ? 'border-blue-600 bg-blue-50 text-blue-800'
              : 'border-slate-300 bg-slate-50 text-slate-500 hover:border-slate-400 hover:text-slate-700'
          }`}
        >
          <Upload className="w-3.5 h-3.5 shrink-0" />
          <span>Drop or click SVG / DXF files here</span>
        </div>

        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-1.5 text-[11px] text-slate-500">
            <span>Import units</span>
            <select
              value={importUnit}
              onChange={(e) => onChangeImportUnit(e.target.value as ImportUnit)}
              className="px-1.5 py-1 text-[11px] font-mono bg-white border border-slate-200 rounded text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-600"
            >
              <option value="auto">Auto</option>
              <option value="mm">mm</option>
              <option value="cm">cm</option>
              <option value="in">in</option>
              <option value="px96">px</option>
            </select>
          </label>
        </div>

        {importStatus && (
          <p
            role={importStatus.kind === 'error' ? 'alert' : 'status'}
            aria-live="polite"
            className={`text-[11px] flex items-start gap-1.5 leading-snug ${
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

      <section className="p-4 border-b border-slate-200 space-y-3">
        <div>
          <h2 className="text-xs font-semibold text-slate-900">Resize imported file</h2>
          <p className="text-[11px] text-slate-500 mt-1">
            Scale all paths together and keep their layout.
          </p>
        </div>
        {importedGroups.length === 0 ? (
          <p className="text-xs text-slate-500">Import an SVG or DXF file to resize its paths together.</p>
        ) : (
          <>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Imported file</span>
              <select
                value={resizeGroupId}
                onChange={(e) => setResizeGroupId(e.target.value)}
                className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-600"
              >
                {importedGroups.map((group) => (
                  <option key={group.id} value={group.id}>{group.name}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Width (mm)</span>
                <input
                  type="number"
                  min="0.01"
                  max={settings.bedWidth}
                  step="any"
                  value={groupTargetWidth}
                  onChange={(e) => {
                    const value = e.target.value;
                    setGroupTargetWidth(value);
                    const width = Number(value);
                    if (keepGroupAspectRatio && selectedImportGroup && width > 0) {
                      setGroupTargetHeight(
                        (width * selectedImportGroup.bounds.height / selectedImportGroup.bounds.width).toFixed(2),
                      );
                    }
                  }}
                  className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Height (mm)</span>
                <input
                  type="number"
                  min="0.01"
                  max={settings.bedHeight}
                  step="any"
                  value={groupTargetHeight}
                  onChange={(e) => {
                    const value = e.target.value;
                    setGroupTargetHeight(value);
                    const height = Number(value);
                    if (keepGroupAspectRatio && selectedImportGroup && height > 0) {
                      setGroupTargetWidth(
                        (height * selectedImportGroup.bounds.width / selectedImportGroup.bounds.height).toFixed(2),
                      );
                    }
                  }}
                  className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                />
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={keepGroupAspectRatio}
                onChange={(e) => setKeepGroupAspectRatio(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              Keep proportions
            </label>
            <button
              type="button"
              disabled={!selectedImportGroup || !canResizeImportGroup || isOptimizing}
              onClick={() => {
                if (selectedImportGroup && canResizeImportGroup) {
                  onResizeImportGroup(
                    selectedImportGroup.id,
                    parsedGroupTargetWidth,
                    parsedGroupTargetHeight,
                  );
                }
              }}
              className="w-full py-2 px-3 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors"
            >
              Resize all paths
            </button>
          </>
        )}
      </section>

      {/* Selected path controls */}
      {selectedPart && (
        <section className="p-4 border-b border-slate-200 space-y-3">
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

          {selectedPartCoG && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 pt-0.5 tabular-nums">
              <span className="text-slate-500">Center of gravity</span>
              <span className="font-mono text-slate-800">
                {selectedPartCoG.x.toFixed(1)}, {selectedPartCoG.y.toFixed(1)} mm
                {selectedPartReport && (
                  <span className="text-violet-700 ml-1.5">
                    · ΔX {Math.abs(selectedPartCoG.x - selectedPartReport.entryPoint.x).toFixed(1)}
                  </span>
                )}
              </span>
            </div>
          )}

          <div className="space-y-2 border-t border-slate-200 pt-3">
            <div className="text-[11px] font-medium text-slate-700">Part size (mm)</div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Width</span>
                <input
                  type="number"
                  min="0.01"
                  max={settings.bedWidth}
                  step="any"
                  value={targetWidth}
                  onChange={(e) => {
                    const value = e.target.value;
                    setTargetWidth(value);
                    const width = Number(value);
                    if (keepPartAspectRatio && selectedPartSize && width > 0) {
                      setTargetHeight(
                        (width * selectedPartSize.height / selectedPartSize.width).toFixed(2),
                      );
                    }
                  }}
                  className="w-full px-1.5 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Height</span>
                <input
                  type="number"
                  min="0.01"
                  max={settings.bedHeight}
                  step="any"
                  value={targetHeight}
                  onChange={(e) => {
                    const value = e.target.value;
                    setTargetHeight(value);
                    const height = Number(value);
                    if (keepPartAspectRatio && selectedPartSize && height > 0) {
                      setTargetWidth(
                        (height * selectedPartSize.width / selectedPartSize.height).toFixed(2),
                      );
                    }
                  }}
                  className="w-full px-1.5 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                />
              </label>
            </div>
            <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
              <input
                type="checkbox"
                checked={keepPartAspectRatio}
                onChange={(e) => setKeepPartAspectRatio(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
              />
              Keep proportions
            </label>
            <button
              type="button"
              disabled={!canResizePart}
              onClick={() => {
                if (selectedPart && canResizePart) {
                  onResizePart(selectedPart.id, parsedTargetWidth, parsedTargetHeight);
                }
              }}
              className="w-full py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors"
            >
              Resize part
            </button>
            <p className="text-[10px] text-slate-500">Dimensions follow the part’s original orientation.</p>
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
              aria-label="Rotate 90° counter-clockwise"
              title="Rotate 90° CCW"
              className="flex-1 min-h-[40px] sm:min-h-0 inline-flex items-center justify-center gap-1 py-1.5 text-[11px] bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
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
              aria-label="Rotate 90° clockwise"
              title="Rotate 90° CW"
              className="flex-1 min-h-[40px] sm:min-h-0 inline-flex items-center justify-center gap-1 py-1.5 text-[11px] bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <RotateCw className="w-3 h-3" />
              90°
            </button>
            <button
              type="button"
              aria-label="Flip horizontal"
              aria-pressed={selectedPart.transform.flipX}
              onClick={() =>
                onUpdatePartTransform(selectedPart.id, { flipX: !selectedPart.transform.flipX }, true)
              }
              title="Flip horizontal"
              className={`min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 bg-white border rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                selectedPart.transform.flipX
                  ? 'border-blue-600 text-blue-700 bg-blue-50'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              <FlipHorizontal2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              aria-label="Flip vertical"
              aria-pressed={selectedPart.transform.flipY}
              onClick={() =>
                onUpdatePartTransform(selectedPart.id, { flipY: !selectedPart.transform.flipY }, true)
              }
              title="Flip vertical"
              className={`min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 bg-white border rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                selectedPart.transform.flipY
                  ? 'border-blue-600 text-blue-700 bg-blue-50'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100'
              }`}
            >
              <FlipVertical2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              aria-label="Duplicate part"
              onClick={() => onDuplicatePart(selectedPart.id)}
              title="Duplicate part"
              className="min-h-[40px] min-w-[40px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
          </div>

          <QuantityControl key={selectedPart.id} onAdd={(n) => onDuplicatePart(selectedPart.id, n)} />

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
          {settings.cutStrategy === 'split_pass' && (
            <div>
              <div className="flex items-center justify-between mb-1">
                <span className="text-[11px] text-slate-500">Exit corner</span>
                {selectedPart.pinnedExitCornerIndex !== null && (
                  <button
                    type="button"
                    onClick={() => onSetPinnedExitCorner(selectedPart.id, null)}
                    className="text-[11px] text-blue-700 hover:underline"
                  >
                    Auto pick
                  </button>
                )}
              </div>
              <select
                value={
                  selectedPart.pinnedExitCornerIndex === null
                    ? 'auto'
                    : String(selectedPart.pinnedExitCornerIndex)
                }
                onChange={(e) =>
                  onSetPinnedExitCorner(
                    selectedPart.id,
                    e.target.value === 'auto' ? null : Number(e.target.value),
                  )
                }
                className="w-full px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
              >
                <option value="auto">Automatic best exit corner</option>
                {getCandidateCorners(selectedPart).map((c) => (
                  <option key={c.index} value={String(c.index)}>
                    Vertex #{c.index} · {c.isSharp ? `${c.turnAngleDeg.toFixed(0)}° sharp` : 'smooth'}
                  </option>
                ))}
              </select>
            </div>
          )}
        </section>
      )}

      {/* Plotter and optimizer settings */}
      <section className="p-4 border-b border-slate-200 space-y-4">
        <h2 className="text-xs font-semibold text-slate-900">Machine Settings</h2>

        {/* Sheet dimensions */}
        <div className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Sheet</h3>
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
          <div className="flex items-center gap-2 text-[11px] text-slate-500">
            <span>Presets:</span>
            <button
              type="button"
              aria-pressed={settings.bedWidth === 1150 && settings.bedHeight === 550}
              onClick={() => onUpdateSettings({ bedWidth: 1150, bedHeight: 550 })}
              className={`font-mono transition-colors rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                settings.bedWidth === 1150 && settings.bedHeight === 550
                  ? 'text-blue-700 font-semibold'
                  : 'hover:text-slate-900'
              }`}
            >
              1150×550
            </button>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <button
              type="button"
              aria-pressed={settings.bedWidth === 1250 && settings.bedHeight === 600}
              onClick={() => onUpdateSettings({ bedWidth: 1250, bedHeight: 600 })}
              className={`font-mono transition-colors rounded px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                settings.bedWidth === 1250 && settings.bedHeight === 600
                  ? 'text-blue-700 font-semibold'
                  : 'hover:text-slate-900'
              }`}
            >
              1250×600
            </button>
          </div>
        </div>

        {/* Nesting */}
        <div className="space-y-2.5 border-t border-slate-200 pt-3">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Nesting</h3>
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
          </div>

          <details className="rounded-md border border-slate-200 bg-white px-3 py-1">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 min-h-[34px] flex items-center select-none">
              Advanced nesting
            </summary>
            <div className="space-y-3 pt-2 pb-2 border-t border-slate-100 mt-1">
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

              <div className="space-y-2">
                <div>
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
                <div>
                  <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={settings.balanceGravityRotation}
                      onChange={(e) => onUpdateSettings({ balanceGravityRotation: e.target.checked })}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Balance rotation for Center of Gravity
                  </label>
                  <p className="text-[10px] text-slate-500 leading-snug mt-0.5 pl-5">
                    Rotates unlocked parts so weight hangs cleanly under the final cut point.
                  </p>
                </div>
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
            </div>
          </details>
        </div>

        {/* Cutting & Precision */}
        <div className="space-y-2.5 border-t border-slate-200 pt-3">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Cutting &amp; Precision
          </h3>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block" title={`Machine limit: ${MAX_FEED_RATE_CM_PER_MIN} cm/min`}>
              <span className="flex items-baseline justify-between gap-1 text-[11px] text-slate-500 mb-1">
                <span>Feed (cm/min)</span>
                <span className="text-[10px] text-slate-500 font-mono tabular-nums">
                  ≤{MAX_FEED_RATE_CM_PER_MIN}
                </span>
              </span>
              <input
                type="number"
                min={MIN_FEED_RATE_CM_PER_MIN}
                max={MAX_FEED_RATE_CM_PER_MIN}
                step={1}
                value={feedCmMinInput}
                onChange={(e) => {
                  const text = e.target.value;
                  setFeedCmMinInput(text);
                  if (text.trim() === '') return;
                  const raw = Number(text);
                  if (!Number.isFinite(raw)) return;
                  const clamped = Math.max(
                    MIN_FEED_RATE_CM_PER_MIN,
                    Math.min(MAX_FEED_RATE_CM_PER_MIN, raw),
                  );
                  onUpdateSettings({
                    feedRateMmPerSec: clamped / 6,
                  });
                }}
                onBlur={() => {
                  const raw = Number(feedCmMinInput);
                  const validCmMin =
                    feedCmMinInput.trim() !== '' && Number.isFinite(raw)
                      ? Math.max(MIN_FEED_RATE_CM_PER_MIN, Math.min(MAX_FEED_RATE_CM_PER_MIN, raw))
                      : DEFAULT_FEED_RATE_CM_PER_MIN;
                  const rounded = Math.round(validCmMin * 10) / 10;
                  setFeedCmMinInput(String(rounded));
                  onUpdateSettings({ feedRateMmPerSec: validCmMin / 6 });
                }}
                className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Kerf (mm)</span>
              <input
                type="number"
                min={0}
                max={6}
                step={0.1}
                value={settings.kerfWidthMm}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onUpdateSettings({
                    kerfWidthMm: Math.max(0, Math.min(6, Number.isFinite(val) ? val : 0)),
                  });
                }}
                className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2.5 items-end">
            <label className="block">
              <span className="text-[11px] text-slate-500 block mb-1">Lead-in (mm)</span>
              <input
                type="number"
                min={0}
                max={40}
                step={1}
                value={settings.leadInRampMm}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onUpdateSettings({
                    leadInRampMm: Math.max(0, Math.min(40, Number.isFinite(val) ? val : 0)),
                  });
                }}
                className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
              />
            </label>
            <div className="text-[10px] leading-snug tabular-nums pb-1">
              {settings.kerfWidthMm > 0 ? (
                <span className="text-slate-600">
                  +{(settings.kerfWidthMm * 0.5).toFixed(2)} mm/side ·{' '}
                  {settings.leadInRampMm > 0 ? `${settings.leadInRampMm} mm lead-in` : 'Direct entry'}
                </span>
              ) : (
                <span className="text-amber-700 font-medium">Kerf off (enter measured kerf)</span>
              )}
            </div>
          </div>

          <details className="rounded-md border border-slate-200 bg-white px-3 py-1">
            <summary className="cursor-pointer text-xs font-medium text-slate-700 min-h-[34px] flex items-center select-none">
              Advanced cutting
            </summary>
            <div className="space-y-3 pt-2 pb-2 border-t border-slate-100 mt-1">
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Wire start point</span>
                <select
                  value={settings.startEdge}
                  onChange={(e) => onUpdateSettings({ startEdge: e.target.value as StartEdge })}
                  className="w-full px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
                >
                  <option value="top-left">Top-Left (0, Height)</option>
                  <option value="bottom-left">Bottom-Left (0, 0)</option>
                  <option value="top-right">Top-Right (Width, Height)</option>
                  <option value="bottom-right">Bottom-Right (Width, 0)</option>
                </select>
              </label>

              <div className="space-y-1.5">
                <div className={settings.cornerLoopMode !== 'none' ? 'grid grid-cols-[1fr_76px] gap-2 items-end' : ''}>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Corner loops</span>
                    <select
                      value={settings.cornerLoopMode}
                      onChange={(e) => onUpdateSettings({ cornerLoopMode: e.target.value as CornerLoopMode })}
                      className="w-full px-2 py-1 text-xs bg-white border border-slate-200 rounded text-slate-800 focus:outline-none focus:ring-1 focus:ring-blue-600"
                    >
                      <option value="none">Off (no loops)</option>
                      <option value="all">All angles</option>
                      <option value="sharp">Sharp angles only (≤ 90°)</option>
                      <option value="flat">Flat angles only (&gt; 90°)</option>
                    </select>
                  </label>
                  {settings.cornerLoopMode !== 'none' && (
                    <label className="block">
                      <span className="text-[11px] text-slate-500 block mb-1">Size (mm)</span>
                      <input
                        type="number"
                        min={0.5}
                        max={10}
                        step={0.5}
                        value={settings.cornerLoopSizeMm}
                        onChange={(e) =>
                          onUpdateSettings({
                            cornerLoopSizeMm: Math.max(0.5, Math.min(10, Number(e.target.value) || 2.5)),
                          })
                        }
                        className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                      />
                    </label>
                  )}
                </div>
                {settings.cornerLoopMode !== 'none' && (
                  <p className="text-[10px] text-slate-500 leading-snug">
                    {settings.cornerLoopMode === 'all'
                      ? 'Adds waste relief loops at all convex corners so bowed wire catches up.'
                      : settings.cornerLoopMode === 'sharp'
                        ? 'Adds waste loops only at right and acute corners (interior angle ≤ 90°).'
                        : 'Adds waste loops only at wide obtuse corners (interior angle > 90°).'}
                  </p>
                )}
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.returnToStart}
                  onChange={(e) => onUpdateSettings({ returnToStart: e.target.checked })}
                  className="accent-blue-700"
                />
                <span>Return wire to start point</span>
              </label>

              <p className="text-[10px] text-slate-500 leading-snug">
                Cut order: upper parts first, each finished at its top with vertical hole slits from above.
              </p>
            </div>
          </details>
        </div>

        {/* Saved material presets & project export/load */}
        <div className="space-y-2 border-t border-slate-200 pt-3">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Presets &amp; Project
          </h3>
          <ProjectAndPresets settings={settings} onApply={onUpdateSettings} />
        </div>

        {/* Optimization result summary (clean text, no pills) */}
        {(lastSummary || parts.length > 0) && (
          <div className="space-y-1.5 border-t border-slate-200 pt-3">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              Path Status
            </h3>
            {lastSummary && (
              <div className="text-[11px] text-slate-600 leading-relaxed tabular-nums">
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
                  <span className="text-slate-500 ml-1">({remPct.toFixed(0)}% free)</span>
                </div>
              )}
            </div>
          );
        })()}
        {parts.length > 0 && validation.isValid && (
          <p className="text-[11px] flex items-center gap-1.5 text-emerald-700 leading-snug">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>
              {toolpath.detourCount > 0
                ? `Valid top-down path · ${toolpath.detourCount} safe ${toolpath.detourCount === 1 ? 'detour' : 'detours'}`
                : 'Valid top-down path · zero crossings'}
            </span>
          </p>
        )}

        {/* Live validation warnings */}
        {parts.length > 0 && !validation.isValid && (
          <div role="alert" aria-live="polite" className="text-[11px] text-red-700 space-y-0.5 pt-1">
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
            {validation.cutPathClearanceIssues.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.cutPathClearanceIssues.length} cut-path pair(s) are closer than 2 mm
              </p>
            )}
            {validation.upperPartFirstViolations.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.upperPartFirstViolations.length} upper-part-first order violation(s)
              </p>
            )}
            {validation.topFinishViolations.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.topFinishViolations.length} part(s) finish &gt;1.5 mm below top
              </p>
            )}
            {validation.verticalSlitViolations.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.verticalSlitViolations.length} non-vertical hole slit(s)
              </p>
            )}
            {validation.uncompletedPartWirePassViolations.length > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.uncompletedPartWirePassViolations.length} wire pass(es) under unfinished part(s)
              </p>
            )}
            {validation.unroutedTravelCount > 0 && (
              <p className="flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {validation.unroutedTravelCount} transition(s) have no safe route
              </p>
            )}
          </div>
        )}
          </div>
        )}
      </section>

    </aside>
  );
}
