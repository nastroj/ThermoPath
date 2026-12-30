import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, FilePlus2, RotateCcw, X } from 'lucide-react';
import type { ImportUnit, PartContour } from '../types/cad';

export interface StagedImportFile {
  fileName: string;
  ext: 'svg' | 'dxf';
  text: string;
}

export interface ImportPreviewData {
  partsByFile: { fileName: string; parts: PartContour[] }[];
  baseWidth: number;
  baseHeight: number;
  detectedUnitsLabel: string;
  recognizedUnit: ImportUnit | null;
  warnings: string[];
  error: string | null;
}

interface ImportFileModalProps {
  files: StagedImportFile[];
  unit: ImportUnit;
  preview: ImportPreviewData;
  bedWidth: number;
  bedHeight: number;
  onChangeUnit: (unit: ImportUnit) => void;
  onCancel: () => void;
  onConfirm: (targetWidthMm: number, targetHeightMm: number) => void;
}

const UNIT_LABELS: Record<ImportUnit, string> = {
  auto: 'Auto',
  mm: 'mm',
  cm: 'cm',
  in: 'in',
  px96: 'px (96 dpi)',
};

export function ImportFileModal({
  files,
  unit,
  preview,
  bedWidth,
  bedHeight,
  onChangeUnit,
  onCancel,
  onConfirm,
}: ImportFileModalProps) {
  const [widthInput, setWidthInput] = useState(() =>
    preview.baseWidth > 0 ? preview.baseWidth.toFixed(2) : '',
  );
  const [heightInput, setHeightInput] = useState(() =>
    preview.baseHeight > 0 ? preview.baseHeight.toFixed(2) : '',
  );
  const [keepProportions, setKeepProportions] = useState(true);

  const dialogRef = useRef<HTMLDivElement>(null);
  const unitSelectRef = useRef<HTMLSelectElement>(null);
  const prevFocusedRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  // Reset keepProportions only when a new file batch opens
  useEffect(() => {
    setKeepProportions(true);
  }, [files]);

  // Sync dimension inputs whenever parsed base dimensions change (initial open or unit switch)
  useEffect(() => {
    if (preview.error || preview.baseWidth <= 0 || preview.baseHeight <= 0) {
      setWidthInput('');
      setHeightInput('');
      return;
    }
    setWidthInput(preview.baseWidth.toFixed(2));
    setHeightInput(preview.baseHeight.toFixed(2));
  }, [preview.error, preview.baseWidth, preview.baseHeight]);

  // Focus management, Escape to cancel, and Tab focus trap
  useEffect(() => {
    prevFocusedRef.current = document.activeElement as HTMLElement | null;
    unitSelectRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancelRef.current();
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

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      prevFocusedRef.current?.focus();
    };
  }, []);

  const parsedWidth = Number(widthInput.replace(',', '.'));
  const parsedHeight = Number(heightInput.replace(',', '.'));
  const hasValidDimensions =
    !preview.error &&
    preview.baseWidth > 0 &&
    preview.baseHeight > 0 &&
    Number.isFinite(parsedWidth) &&
    parsedWidth > 0 &&
    Number.isFinite(parsedHeight) &&
    parsedHeight > 0;
  const exceedsBed =
    hasValidDimensions && (parsedWidth > bedWidth || parsedHeight > bedHeight);

  const totalParts = preview.partsByFile.reduce((sum, item) => sum + item.parts.length, 0);
  const totalHoles = preview.partsByFile.reduce(
    (sum, item) => sum + item.parts.reduce((h, p) => h + (p.localHoles?.length ?? 0), 0),
    0,
  );

  const isDimensionModified =
    hasValidDimensions &&
    (Math.abs(parsedWidth - preview.baseWidth) > 0.02 ||
      Math.abs(parsedHeight - preview.baseHeight) > 0.02);

  const titleText =
    files.length === 1 ? 'Add file to bed' : `Add ${files.length} files to bed`;
  const fileSummary =
    files.length === 1
      ? files[0].fileName
      : `${files.map((f) => f.fileName).join(', ')}`;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasValidDimensions) return;
    onConfirm(parsedWidth, parsedHeight);
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-file-dialog-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/35 backdrop-blur-[2px]"
    >
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md bg-white border border-slate-200 rounded-lg shadow-xl overflow-hidden"
      >
        <div className="flex items-start gap-3 px-5 pt-5 pb-3 border-b border-slate-100">
          <div className="w-9 h-9 rounded-md bg-blue-50 border border-blue-100 flex items-center justify-center shrink-0">
            <FilePlus2 className="w-4 h-4 text-blue-700" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2
              id="import-file-dialog-title"
              className="text-sm font-semibold text-slate-900 leading-snug"
            >
              {titleText}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5 truncate" title={fileSummary}>
              {fileSummary}
              {!preview.error && totalParts > 0 && (
                <>
                  {' '}
                  · <span className="font-mono tabular-nums">{totalParts}</span>{' '}
                  {totalParts === 1 ? 'part' : 'parts'}
                  {totalHoles > 0 && (
                    <>
                      , <span className="font-mono tabular-nums">{totalHoles}</span>{' '}
                      {totalHoles === 1 ? 'hole' : 'holes'}
                    </>
                  )}
                </>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close import dialog"
            className="min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 -mr-1 -mt-1 p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Units selection */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="import-units-select" className="text-xs font-medium text-slate-700">
                Units
              </label>
              <span className="text-[11px] text-slate-500 font-mono">
                {preview.recognizedUnit
                  ? `Detected: ${UNIT_LABELS[preview.recognizedUnit]}`
                  : preview.detectedUnitsLabel
                    ? `No unit tag (${preview.detectedUnitsLabel})`
                    : 'Default: Auto'}
              </span>
            </div>
            <select
              id="import-units-select"
              ref={unitSelectRef}
              value={unit}
              onChange={(e) => onChangeUnit(e.target.value as ImportUnit)}
              className="w-full px-2.5 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
            >
              <option value="auto">Auto</option>
              <option value="mm">mm</option>
              <option value="cm">cm</option>
              <option value="in">in</option>
              <option value="px96">px (96 dpi)</option>
            </select>
          </div>

          {/* Dimensions */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-700">Dimensions</span>
              {isDimensionModified && (
                <button
                  type="button"
                  onClick={() => {
                    setWidthInput(preview.baseWidth.toFixed(2));
                    setHeightInput(preview.baseHeight.toFixed(2));
                  }}
                  className="inline-flex items-center gap-1 text-[11px] text-blue-700 hover:text-blue-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  <span>Reset size</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Width (mm)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={Boolean(preview.error) || preview.baseWidth <= 0}
                  value={widthInput}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                    setWidthInput(value);
                    const nextW = Number(value.replace(',', '.'));
                    if (
                      keepProportions &&
                      preview.baseWidth > 0 &&
                      preview.baseHeight > 0 &&
                      Number.isFinite(nextW) &&
                      nextW > 0
                    ) {
                      setHeightInput(((nextW * preview.baseHeight) / preview.baseWidth).toFixed(2));
                    }
                  }}
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-md text-slate-800 disabled:bg-slate-100 disabled:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </label>

              <label className="block">
                <span className="text-[11px] text-slate-500 block mb-1">Height (mm)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  disabled={Boolean(preview.error) || preview.baseHeight <= 0}
                  value={heightInput}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value !== '' && !/^\d*(?:[.,]\d*)?$/.test(value)) return;
                    setHeightInput(value);
                    const nextH = Number(value.replace(',', '.'));
                    if (
                      keepProportions &&
                      preview.baseWidth > 0 &&
                      preview.baseHeight > 0 &&
                      Number.isFinite(nextH) &&
                      nextH > 0
                    ) {
                      setWidthInput(((nextH * preview.baseWidth) / preview.baseHeight).toFixed(2));
                    }
                  }}
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums bg-white border border-slate-300 rounded-md text-slate-800 disabled:bg-slate-100 disabled:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                />
              </label>
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={keepProportions}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setKeepProportions(checked);
                    if (
                      checked &&
                      preview.baseWidth > 0 &&
                      preview.baseHeight > 0 &&
                      Number.isFinite(parsedWidth) &&
                      parsedWidth > 0
                    ) {
                      setHeightInput(
                        ((parsedWidth * preview.baseHeight) / preview.baseWidth).toFixed(2),
                      );
                    }
                  }}
                  className="accent-blue-700 rounded"
                />
                <span>Keep proportions</span>
              </label>

              {!preview.error && preview.baseWidth > 0 && (
                <span className="text-[11px] font-mono tabular-nums text-slate-500">
                  Bed: {bedWidth} × {bedHeight} mm
                </span>
              )}
            </div>
          </div>

          {/* Errors / Warnings */}
          {preview.error && (
            <div
              role="alert"
              className="flex items-start gap-2 p-2.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-700 leading-relaxed"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{preview.error}</span>
            </div>
          )}

          {!preview.error && exceedsBed && (
            <div
              role="status"
              className="flex items-start gap-2 p-2.5 rounded-md bg-amber-50 border border-amber-200 text-xs text-amber-800 leading-relaxed"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                Dimensions ({parsedWidth.toFixed(0)} × {parsedHeight.toFixed(0)} mm) exceed the{' '}
                {bedWidth} × {bedHeight} mm bed. Try switching Units or resizing above.
              </span>
            </div>
          )}

          {!preview.error && preview.warnings.length > 0 && (
            <div className="space-y-1">
              {preview.warnings.map((warning, index) => (
                <p
                  key={index}
                  className="flex items-start gap-1.5 text-[11px] text-amber-800 leading-snug"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{warning}</span>
                </p>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3.5 bg-slate-50 border-t border-slate-200">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[38px] sm:min-h-0 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!hasValidDimensions}
            className="inline-flex items-center gap-1.5 min-h-[38px] sm:min-h-0 px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:bg-slate-300 disabled:text-slate-500 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <FilePlus2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Add to bed</span>
          </button>
        </div>
      </form>
    </div>
  );
}
