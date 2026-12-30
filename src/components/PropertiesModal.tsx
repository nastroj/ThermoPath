import { useEffect, useRef, useState } from 'react';
import {
  Copy,
  FlipHorizontal2,
  FlipVertical2,
  Group,
  Lock,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Trash2,
  Ungroup,
  Unlock,
  X,
} from 'lucide-react';
import { NumericInput } from './NumericInput';
import { QuantityControl } from './QuantityControl';
import type { ComputedToolpath, MachineSettings, PartContour } from '../types/cad';
import {
  getBoundingBox,
  getCandidateCorners,
  getPartCenterOfGravity,
  normalizeAngleDeg,
} from '../core/geometry';
import { getCommonGroupInfo, getSelectionBounds } from '../core/assembly';

interface PropertiesModalProps {
  parts: PartContour[];
  selectedPartIds: string[];
  settings: MachineSettings;
  toolpath: ComputedToolpath;
  onSelectPart: (partId: string) => void;
  onUpdatePartTransform: (
    partId: string,
    patch: Partial<PartContour['transform']>,
    recordHistory?: boolean,
  ) => void;
  onResizePart: (partId: string, width: number, height: number) => void;
  onResetPartTransform: (partId: string) => void;
  onDuplicatePart: (partId: string, count?: number) => void;
  onClearPin: (partId: string) => void;
  onSetPinnedCorner: (partId: string, cornerIndex: number | null) => void;
  onSetPinnedExitCorner: (partId: string, cornerIndex: number | null) => void;
  onGroupSelected: () => void;
  onUngroupSelected: () => void;
  onTranslateSelected: (dx: number, dy: number, recordHistory?: boolean) => void;
  onRotateSelectedAroundCenter: (deltaDeg: number, recordHistory?: boolean) => void;
  onFlipSelectedAroundCenter: (axis: 'x' | 'y') => void;
  onResizeAssembly: (targetWidth: number, targetHeight: number) => void;
  onLockSelected: (locked: boolean) => void;
  onResetSelectedTransforms: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
  onClose: () => void;
}

export function PropertiesModal({
  parts,
  selectedPartIds,
  settings,
  toolpath,
  onSelectPart,
  onUpdatePartTransform,
  onResizePart,
  onResetPartTransform,
  onDuplicatePart,
  onClearPin,
  onSetPinnedCorner,
  onSetPinnedExitCorner,
  onGroupSelected,
  onUngroupSelected,
  onTranslateSelected,
  onRotateSelectedAroundCenter,
  onFlipSelectedAroundCenter,
  onResizeAssembly,
  onLockSelected,
  onResetSelectedTransforms,
  onDuplicateSelected,
  onDeleteSelected,
  onClose,
}: PropertiesModalProps) {
  const [targetWidth, setTargetWidth] = useState('');
  const [targetHeight, setTargetHeight] = useState('');
  const [keepAspectRatio, setKeepAspectRatio] = useState(true);
  const [customRotateDeg, setCustomRotateDeg] = useState(15);

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const pushTransformHistoryRef = useRef(false);

  const selectedIdSet = new Set(selectedPartIds);
  const selectedParts = parts.filter((p) => selectedIdSet.has(p.id));
  const selectedPart = selectedParts.length === 1 ? selectedParts[0] : null;
  const isMultiSelected = selectedParts.length >= 2;
  const selectionBounds = isMultiSelected ? getSelectionBounds(parts, selectedPartIds) : null;
  const commonGroup = isMultiSelected ? getCommonGroupInfo(parts, selectedPartIds) : null;
  const allSelectedLocked = selectedParts.length > 0 && selectedParts.every((p) => p.locked);

  const selectedPartSize = selectedPart ? getBoundingBox(selectedPart.localPoints) : null;
  const reportByPart = new Map(toolpath.partReports.map((r) => [r.partId, r]));
  const selectedPartReport = selectedPart ? reportByPart.get(selectedPart.id) ?? null : null;
  const selectedPartCoG = selectedPart
    ? selectedPartReport?.centerOfGravity ?? getPartCenterOfGravity(selectedPart)
    : null;

  const activeSelectionKey = isMultiSelected
    ? `multi:${selectedPartIds.join(',')}`
    : selectedPart
      ? `single:${selectedPart.id}`
      : '';
  const activeSizeWidth = isMultiSelected ? selectionBounds?.width : selectedPartSize?.width;
  const activeSizeHeight = isMultiSelected ? selectionBounds?.height : selectedPartSize?.height;

  useEffect(() => {
    if (activeSizeWidth === undefined || activeSizeHeight === undefined) return;
    const w = activeSizeWidth.toFixed(2);
    const h = activeSizeHeight.toFixed(2);
    setTargetWidth((prev) => (prev === w ? prev : w));
    setTargetHeight((prev) => (prev === h ? prev : h));
  }, [activeSelectionKey, activeSizeWidth, activeSizeHeight]);

  useEffect(() => {
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const container = dialogRef.current;
        if (!container) return;
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      prevFocusedRef.current?.focus();
    };
  }, []);

  const parsedTargetWidth = Number(targetWidth.replace(',', '.'));
  const parsedTargetHeight = Number(targetHeight.replace(',', '.'));
  const canResize =
    Number.isFinite(parsedTargetWidth) &&
    parsedTargetWidth > 0 &&
    parsedTargetWidth <= settings.bedWidth &&
    Number.isFinite(parsedTargetHeight) &&
    parsedTargetHeight > 0 &&
    parsedTargetHeight <= settings.bedHeight;

  const orderedParts = [...parts].sort((a, b) => a.order - b.order);

  const modalTitle = selectedPart
    ? selectedPart.name
    : isMultiSelected
      ? (commonGroup?.groupName ?? 'Multi-part selection')
      : 'Properties';

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="properties-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-slate-900/40 backdrop-blur-[2px]"
    >
      <div className="w-full sm:max-w-lg bg-white border-t sm:border border-slate-200 rounded-t-2xl sm:rounded-lg shadow-2xl flex flex-col max-h-[88dvh] sm:max-h-[86vh] pb-[env(safe-area-inset-bottom)] sm:pb-0">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-slate-200 shrink-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-md bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0 mt-0.5">
              <SlidersHorizontal className="w-4 h-4 text-blue-700" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2
                id="properties-dialog-title"
                className="text-sm font-semibold text-slate-900 truncate"
              >
                {modalTitle}
              </h2>
              <p className="text-[11px] text-slate-500 tabular-nums truncate">
                {selectedPart && selectedPartSize ? (
                  <>
                    <span>{selectedPart.source}</span>
                    <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                    <span className="font-mono">
                      {selectedPartSize.width.toFixed(1)} × {selectedPartSize.height.toFixed(1)} mm
                    </span>
                    {selectedPart.groupName && (
                      <>
                        <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                        <span className="text-blue-700 font-medium">{selectedPart.groupName}</span>
                      </>
                    )}
                    {selectedPart.locked && (
                      <>
                        <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                        <span className="text-blue-700">Locked</span>
                      </>
                    )}
                  </>
                ) : isMultiSelected ? (
                  <>
                    <span>{selectedParts.length} parts</span>
                    <span className="mx-1 text-slate-300" aria-hidden="true">·</span>
                    <span>{commonGroup?.groupId ? 'Grouped assembly' : 'Ungrouped'}</span>
                  </>
                ) : (
                  'Part & group properties'
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {selectedPart && (
              <button
                type="button"
                onClick={() => onResetPartTransform(selectedPart.id)}
                className="min-h-[36px] sm:min-h-0 px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded whitespace-nowrap"
              >
                Reset
              </button>
            )}
            {isMultiSelected && (
              <button
                type="button"
                onClick={onResetSelectedTransforms}
                className="min-h-[36px] sm:min-h-0 px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded whitespace-nowrap"
              >
                Reset
              </button>
            )}
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close properties"
              className="min-h-[36px] min-w-[36px] sm:min-h-[30px] sm:min-w-[30px] inline-flex items-center justify-center text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="overflow-y-auto cad-scroll px-4 sm:px-5 py-4 space-y-4">
          {/* Empty selection state */}
          {!selectedPart && !isMultiSelected && (
            <div className="space-y-3 py-2">
              {orderedParts.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-6">
                  No contours loaded on the bed yet. Add an SVG or DXF file or open a sample job first.
                </p>
              ) : (
                <>
                  <p className="text-xs text-slate-600">
                    No part is currently selected. Pick a part below or select one or more parts on the bed.
                  </p>
                  <ul className="divide-y divide-slate-200 border border-slate-200 rounded-md max-h-60 overflow-y-auto cad-scroll">
                    {orderedParts.map((part, idx) => (
                      <li key={part.id}>
                        <button
                          type="button"
                          onClick={() => onSelectPart(part.id)}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-slate-50 transition-colors"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <span className="font-mono text-[11px] tabular-nums text-slate-400 shrink-0">
                              {idx + 1}
                            </span>
                            <span className="text-xs font-medium text-slate-800 truncate">
                              {part.name}
                            </span>
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-slate-500 shrink-0">
                            {part.groupName ? `${part.groupName} · ` : ''}
                            {part.transform.rotationDeg.toFixed(0)}°
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}

          {/* Multi-part / Assembly selection */}
          {isMultiSelected && selectionBounds && (
            <>
              <div className="flex items-center gap-1.5 flex-wrap">
                {!commonGroup?.groupId && (
                  <button
                    type="button"
                    onClick={onGroupSelected}
                    className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md transition-colors whitespace-nowrap"
                  >
                    <Group className="w-3.5 h-3.5 shrink-0" />
                    <span>Group</span>
                  </button>
                )}
                {commonGroup && commonGroup.distinctGroupCount > 0 && (
                  <button
                    type="button"
                    onClick={onUngroupSelected}
                    className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap"
                  >
                    <Ungroup className="w-3.5 h-3.5 shrink-0" />
                    <span>Ungroup</span>
                  </button>
                )}
                <button
                  type="button"
                  aria-pressed={allSelectedLocked}
                  onClick={() => onLockSelected(!allSelectedLocked)}
                  title={
                    allSelectedLocked
                      ? 'Unlock parts so Auto-Optimize can move them'
                      : 'Lock relative layout during Auto-Optimize'
                  }
                  className={`min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded-md transition-colors whitespace-nowrap ${
                    allSelectedLocked
                      ? 'border-blue-600 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {allSelectedLocked ? (
                    <Lock className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <Unlock className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{allSelectedLocked ? 'Locked' : 'Lock'}</span>
                </button>
                <button
                  type="button"
                  onClick={onDuplicateSelected}
                  aria-label="Duplicate selection"
                  title="Duplicate selection"
                  className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded-md text-slate-700 hover:bg-slate-100"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onDeleteSelected();
                    onClose();
                  }}
                  aria-label="Delete selection"
                  title="Delete selected parts"
                  className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[32px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded-md text-slate-700 hover:text-red-700 hover:bg-red-50 hover:border-red-200"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Placement & Rotation */}
              <div className="space-y-2.5 border-t border-slate-200 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Position &amp; Orientation
                </h3>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Center X (mm)</span>
                    <NumericInput
                      key={`cx-${activeSelectionKey}`}
                      decimals={1}
                      step={1}
                      fallbackValue={selectionBounds.center.x}
                      value={selectionBounds.center.x}
                      onFirstEditInFocus={() => {
                        pushTransformHistoryRef.current = true;
                      }}
                      onCommit={(nextX) => {
                        const record = pushTransformHistoryRef.current;
                        pushTransformHistoryRef.current = false;
                        onTranslateSelected(nextX - selectionBounds.center.x, 0, record);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Center Y (mm)</span>
                    <NumericInput
                      key={`cy-${activeSelectionKey}`}
                      decimals={1}
                      step={1}
                      fallbackValue={selectionBounds.center.y}
                      value={selectionBounds.center.y}
                      onFirstEditInFocus={() => {
                        pushTransformHistoryRef.current = true;
                      }}
                      onCommit={(nextY) => {
                        const record = pushTransformHistoryRef.current;
                        pushTransformHistoryRef.current = false;
                        onTranslateSelected(0, nextY - selectionBounds.center.y, record);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onRotateSelectedAroundCenter(90, true)}
                    aria-label="Rotate assembly 90° counter-clockwise"
                    title="Rotate assembly 90° CCW"
                    className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    90°
                  </button>
                  <button
                    type="button"
                    onClick={() => onRotateSelectedAroundCenter(-90, true)}
                    aria-label="Rotate assembly 90° clockwise"
                    title="Rotate assembly 90° CW"
                    className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                    90°
                  </button>
                  <button
                    type="button"
                    onClick={() => onFlipSelectedAroundCenter('x')}
                    aria-label="Flip assembly horizontal"
                    title="Flip assembly horizontally"
                    className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
                  >
                    <FlipHorizontal2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onFlipSelectedAroundCenter('y')}
                    aria-label="Flip assembly vertical"
                    title="Flip assembly vertically"
                    className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100"
                  >
                    <FlipVertical2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="flex items-end gap-1.5">
                  <label className="flex-1 block">
                    <span className="text-[11px] text-slate-500 block mb-1">Rotate step (°)</span>
                    <NumericInput
                      decimals={1}
                      step={15}
                      min={-360}
                      max={360}
                      fallbackValue={15}
                      value={customRotateDeg}
                      onCommit={(deg) => setCustomRotateDeg(deg)}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => onRotateSelectedAroundCenter(customRotateDeg, true)}
                    aria-label="Apply CCW assembly rotation"
                    className="min-h-[34px] px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100 whitespace-nowrap"
                  >
                    Rotate +
                  </button>
                  <button
                    type="button"
                    onClick={() => onRotateSelectedAroundCenter(-customRotateDeg, true)}
                    aria-label="Apply CW assembly rotation"
                    className="min-h-[34px] px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100 whitespace-nowrap"
                  >
                    Rotate -
                  </button>
                </div>
              </div>

              {/* Assembly Size */}
              <div className="space-y-2.5 border-t border-slate-200 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Assembly size (mm)
                </h3>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Width</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={targetWidth}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                        setTargetWidth(value);
                        const width = Number(value.replace(',', '.'));
                        if (keepAspectRatio && selectionBounds.width > 0 && width > 0) {
                          setTargetHeight(
                            (width * selectionBounds.height / selectionBounds.width).toFixed(2),
                          );
                        }
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Height</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={targetHeight}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                        setTargetHeight(value);
                        const height = Number(value.replace(',', '.'));
                        if (keepAspectRatio && selectionBounds.height > 0 && height > 0) {
                          setTargetWidth(
                            (height * selectionBounds.width / selectionBounds.height).toFixed(2),
                          );
                        }
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={keepAspectRatio}
                      onChange={(e) => setKeepAspectRatio(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Keep proportions
                  </label>
                  <button
                    type="button"
                    disabled={!canResize}
                    onClick={() => {
                      if (canResize) {
                        onResizeAssembly(parsedTargetWidth, parsedTargetHeight);
                      }
                    }}
                    className="min-h-[34px] px-3.5 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap"
                  >
                    Resize assembly
                  </button>
                </div>
              </div>

              <p className="text-[11px] text-slate-500 leading-snug border-t border-slate-100 pt-2.5">
                Auto-Optimize nests unlocked parts individually; lock the assembly to keep this layout fixed.
              </p>
            </>
          )}

          {/* Single-part selection */}
          {selectedPart && (
            <>
              {/* Quick transform & lock actions */}
              <div className="flex items-center gap-1.5 flex-wrap">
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
                  className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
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
                  className="flex-1 min-h-[38px] sm:min-h-[32px] inline-flex items-center justify-center gap-1 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                >
                  <RotateCw className="w-3.5 h-3.5" />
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
                  className={`min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 border rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    selectedPart.transform.flipX
                      ? 'border-blue-600 text-blue-700 bg-blue-50'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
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
                  className={`min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 border rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    selectedPart.transform.flipY
                      ? 'border-blue-600 text-blue-700 bg-blue-50'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  <FlipVertical2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={selectedPart.locked ? `Unlock ${selectedPart.name}` : `Lock ${selectedPart.name}`}
                  aria-pressed={selectedPart.locked}
                  onClick={() => onLockSelected(!selectedPart.locked)}
                  title={selectedPart.locked ? 'Unlock part' : 'Lock part transform'}
                  className={`min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 border rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                    selectedPart.locked
                      ? 'border-blue-600 text-blue-700 bg-blue-50'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {selectedPart.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                </button>
                <button
                  type="button"
                  aria-label="Duplicate part"
                  onClick={() => onDuplicatePart(selectedPart.id)}
                  title="Duplicate part"
                  className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${selectedPart.name}`}
                  onClick={() => {
                    onDeleteSelected();
                    onClose();
                  }}
                  title="Delete part"
                  className="min-h-[38px] min-w-[38px] sm:min-h-[32px] sm:min-w-[34px] inline-flex items-center justify-center p-1.5 bg-white border border-slate-200 rounded text-slate-700 hover:text-red-700 hover:bg-red-50 hover:border-red-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>

              {/* Placement & Angle */}
              <div className="space-y-2 border-t border-slate-200 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Position &amp; Rotation
                </h3>
                <div className="grid grid-cols-3 gap-2.5">
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">X (mm)</span>
                    <NumericInput
                      key={`x-${selectedPart.id}`}
                      decimals={1}
                      step={1}
                      fallbackValue={0}
                      value={selectedPart.transform.x}
                      onFirstEditInFocus={() => {
                        pushTransformHistoryRef.current = true;
                      }}
                      onCommit={(x) => {
                        const record = pushTransformHistoryRef.current;
                        pushTransformHistoryRef.current = false;
                        onUpdatePartTransform(selectedPart.id, { x }, record);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Y (mm)</span>
                    <NumericInput
                      key={`y-${selectedPart.id}`}
                      decimals={1}
                      step={1}
                      fallbackValue={0}
                      value={selectedPart.transform.y}
                      onFirstEditInFocus={() => {
                        pushTransformHistoryRef.current = true;
                      }}
                      onCommit={(y) => {
                        const record = pushTransformHistoryRef.current;
                        pushTransformHistoryRef.current = false;
                        onUpdatePartTransform(selectedPart.id, { y }, record);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Angle (°)</span>
                    <NumericInput
                      key={`rot-${selectedPart.id}`}
                      decimals={1}
                      step={1}
                      fallbackValue={0}
                      normalize={normalizeAngleDeg}
                      value={selectedPart.transform.rotationDeg}
                      onFirstEditInFocus={() => {
                        pushTransformHistoryRef.current = true;
                      }}
                      onCommit={(rotationDeg) => {
                        const record = pushTransformHistoryRef.current;
                        pushTransformHistoryRef.current = false;
                        onUpdatePartTransform(selectedPart.id, { rotationDeg }, record);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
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
              </div>

              {/* Part Size */}
              <div className="space-y-2.5 border-t border-slate-200 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Part size (mm)
                </h3>
                <div className="grid grid-cols-2 gap-2.5">
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Width</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={targetWidth}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                        setTargetWidth(value);
                        const width = Number(value.replace(',', '.'));
                        if (keepAspectRatio && selectedPartSize && width > 0) {
                          setTargetHeight(
                            (width * selectedPartSize.height / selectedPartSize.width).toFixed(2),
                          );
                        }
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[11px] text-slate-500 block mb-1">Height</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={targetHeight}
                      onChange={(e) => {
                        const value = e.target.value;
                        if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                        setTargetHeight(value);
                        const height = Number(value.replace(',', '.'));
                        if (keepAspectRatio && selectedPartSize && height > 0) {
                          setTargetWidth(
                            (height * selectedPartSize.width / selectedPartSize.height).toFixed(2),
                          );
                        }
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600"
                    />
                  </label>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={keepAspectRatio}
                      onChange={(e) => setKeepAspectRatio(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                    />
                    Keep proportions
                  </label>
                  <button
                    type="button"
                    disabled={!canResize}
                    onClick={() => {
                      if (selectedPart && canResize) {
                        onResizePart(selectedPart.id, parsedTargetWidth, parsedTargetHeight);
                      }
                    }}
                    className="min-h-[34px] px-3.5 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors whitespace-nowrap"
                  >
                    Resize part
                  </button>
                </div>
                <p className="text-[10px] text-slate-500">
                  Dimensions follow the part’s original orientation.
                </p>
              </div>

              {/* Duplicate batch */}
              <div className="border-t border-slate-200 pt-3">
                <QuantityControl
                  key={selectedPart.id}
                  onAdd={(n) => onDuplicatePart(selectedPart.id, n)}
                />
              </div>

              {/* Entry / Exit corners */}
              <div className="space-y-3 border-t border-slate-200 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  Cut Path Anchors
                </h3>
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
                    value={
                      selectedPart.pinnedEntryCornerIndex === null
                        ? 'auto'
                        : String(selectedPart.pinnedEntryCornerIndex)
                    }
                    onChange={(e) =>
                      onSetPinnedCorner(
                        selectedPart.id,
                        e.target.value === 'auto' ? null : Number(e.target.value),
                      )
                    }
                    className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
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
                      className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-800 font-mono focus:outline-none focus:ring-1 focus:ring-blue-600"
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
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-slate-200 bg-slate-50/80 rounded-b-lg shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] sm:min-h-0 px-4 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
